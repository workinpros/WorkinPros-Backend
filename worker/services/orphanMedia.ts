// p456 (audit 257): orphan upload sweep.
//
// Files are uploaded first and attached second (a project, a chat, a
// profile). An upload that is never attached — or whose attachment was
// later replaced — used to sit in R2 forever: quiet cost, and a private
// photo staying readable-by-key long after the person moved on.
//
// The sweep is deliberately conservative:
//  - grace period: nothing younger than ORPHAN_GRACE_MS is a candidate;
//  - 'verification' uploads are never swept (identity documents);
//  - a key is deleted only when EVERY reference probe below misses;
//  - any probe error (a table or column moved) counts as "referenced",
//    so a schema change can only ever stop deletions, never cause one;
//  - at most ORPHAN_BATCH rows per run, oldest first;
//  - R2 delete happens before the media-row delete; if R2 fails, the
//    row stays and a later run retries.

import { listOrphanMediaCandidates, deleteMediaRowByKey } from '../db/queries'

export const ORPHAN_GRACE_MS = 7 * 24 * 60 * 60 * 1000
export const ORPHAN_BATCH = 100

// [sql, binds(key)] — each returns a row when the key is still referenced.
// #195/#196: this is the ONE list of every place a stored file can be
// referenced. The orphan sweep and every user-facing delete path
// (releaseMediaKeys below) both check it, and a guard test fails if a new
// *_key / *_keys column appears in the schema without a probe here.
export const REFERENCE_PROBES: string[] = [
  "SELECT 1 AS hit FROM users WHERE avatar_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM projects WHERE instr(photo_keys, ?) > 0 LIMIT 1",
  "SELECT 1 AS hit FROM quick_jobs WHERE instr(photo_keys, ?) > 0 LIMIT 1",
  "SELECT 1 AS hit FROM junk_it_requests WHERE instr(photo_keys, ?) > 0 LIMIT 1",
  "SELECT 1 AS hit FROM messages WHERE attachment_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM profile_photos WHERE key = ? LIMIT 1",
  "SELECT 1 AS hit FROM pro_profiles WHERE logo_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM pro_profiles WHERE banner_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_profiles WHERE photo_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_profiles WHERE banner_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_listings WHERE cover_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_listing_photos WHERE key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_photos WHERE key = ? LIMIT 1",
  "SELECT 1 AS hit FROM transaction_photos WHERE key = ? LIMIT 1",
  "SELECT 1 AS hit FROM transactions WHERE cover_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM pending_signups WHERE avatar_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM pending_signups WHERE instr(profile_json, ?) > 0 LIMIT 1",
  "SELECT 1 AS hit FROM pro_verifications WHERE insurance_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM pro_verifications WHERE business_license_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM pro_verifications WHERE instr(other_keys, ?) > 0 LIMIT 1",
]

export async function isMediaKeyReferenced(db: D1Database, key: string): Promise<boolean> {
  const jsonNeedle = `"${key}"`
  for (const sql of REFERENCE_PROBES) {
    const arg = sql.includes('instr(') ? jsonNeedle : key
    try {
      const row = await db.prepare(sql).bind(arg).first<{ hit: number }>()
      if (row) return true
    } catch {
      return true // fail safe: a broken probe means "keep the file"
    }
  }
  return false
}

export async function sweepOrphanMedia(
  env: { DB: D1Database; MEDIA: R2Bucket },
  now = Date.now(),
): Promise<{ scanned: number; deleted: number; kept: number }> {
  const cutoff = new Date(now - ORPHAN_GRACE_MS).toISOString()
  const candidates = await listOrphanMediaCandidates(env.DB, cutoff, ORPHAN_BATCH)
  let deleted = 0
  let kept = 0
  for (const row of candidates) {
    if (await isMediaKeyReferenced(env.DB, row.key)) { kept++; continue }
    try {
      await env.MEDIA.delete(row.key)
    } catch {
      kept++
      continue
    }
    await deleteMediaRowByKey(env.DB, row.key)
    deleted++
  }
  return { scanned: candidates.length, deleted, kept }
}

/**
 * #195/#196: the one way a user-facing delete removes stored files.
 *
 * Call it AFTER the database rows that pointed at `keys` are gone. Each key
 * is deleted from R2 (and its media row dropped) only when nothing else
 * still references it — so a photo used in two places (a portfolio photo
 * that is also a listing cover, a listing photo reused on another listing)
 * survives deleting one of them (#196), and a photo nothing uses any more
 * is actually removed instead of staying readable by link forever (#195).
 *
 * Same safety rules as the sweep: a probe error counts as "referenced";
 * 'verification' uploads are never deleted here; R2 goes first and the
 * media row only after it, so a failed R2 delete leaves the row for the
 * hourly orphan sweep to retry. Never throws — the rows are already gone.
 *
 * Account deletion does NOT use this: it removes every file the account
 * owns, references or not (accountDeletion.ts).
 */
export async function releaseMediaKeys(
  env: { DB: D1Database; MEDIA: R2Bucket },
  keys: Iterable<string | null | undefined>,
): Promise<{ deleted: string[]; kept: string[]; failed: string[] }> {
  const deleted: string[] = []
  const kept: string[] = []
  const failed: string[] = []
  const unique = [...new Set([...keys].filter((k): k is string => typeof k === 'string' && k.length > 0))]
  for (const key of unique) {
    try {
      const media = await env.DB.prepare('SELECT purpose FROM media WHERE key = ?')
        .bind(key).first<{ purpose: string | null }>()
      if (media?.purpose === 'verification' || (await isMediaKeyReferenced(env.DB, key))) {
        kept.push(key)
        continue
      }
    } catch {
      kept.push(key) // fail safe
      continue
    }
    try {
      await env.MEDIA.delete(key)
    } catch (err: any) {
      failed.push(key)
      console.error('[media-release] R2 delete failed; orphan sweep will retry', key, err?.message)
      continue
    }
    try { await deleteMediaRowByKey(env.DB, key) } catch { /* file is gone; a stale row is harmless */ }
    deleted.push(key)
  }
  return { deleted, kept, failed }
}
