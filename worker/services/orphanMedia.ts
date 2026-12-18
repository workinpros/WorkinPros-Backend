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
const REFERENCE_PROBES: string[] = [
  "SELECT 1 AS hit FROM users WHERE avatar_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM projects WHERE instr(photo_keys, ?) > 0 LIMIT 1",
  "SELECT 1 AS hit FROM quick_jobs WHERE instr(photo_keys, ?) > 0 LIMIT 1",
  "SELECT 1 AS hit FROM junk_it_requests WHERE instr(photo_keys, ?) > 0 LIMIT 1",
  "SELECT 1 AS hit FROM messages WHERE attachment_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM profile_photos WHERE key = ? LIMIT 1",
  "SELECT 1 AS hit FROM pro_profiles WHERE logo_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_profiles WHERE photo_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_profiles WHERE banner_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_listings WHERE cover_key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_listing_photos WHERE key = ? LIMIT 1",
  "SELECT 1 AS hit FROM realtor_photos WHERE key = ? LIMIT 1",
  "SELECT 1 AS hit FROM transaction_photos WHERE key = ? LIMIT 1",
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
