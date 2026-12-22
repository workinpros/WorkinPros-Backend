// The ONLY file that touches D1. Routers call these functions; never raw SQL elsewhere.
// All queries parameterized with .bind(). Grows per module; Step 1 = accounts/auth.

import type {
  Role, UserRow, UserStatus, ProjectRow, QuoteRow, QuickJobRow, BidRow, BookingRow,
  ProjectStatus, BookingStatus, JunkItRequestRow, JunkItProPreferencesRow,
} from '../types'
import { bookingCursorFromRow, decodeBookingCursor, encodeBookingCursor, type BookingCursor } from '../services/bookingPages'
import { expiresAtFrom } from '../services/junkIt'
import { PROJECT_TTL_MS } from '../services/expiry'
import { AFFILIATE_HOLD_DAYS, commissionReleaseAt, walletBalances } from '../services/affiliateLedger'
import { validAreas } from '../services/areas'
import { directoryCategoryNames, renamedServiceName } from '../services/leadCategories'
import { liveProVerifiedStatus, proBadgeMissing } from '../services/proVisibility'
import { isListedDirectoryProRow } from '../services/proVisibility'

export function uuid(): string {
  return crypto.randomUUID()
}

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, '.000Z')
}

// ── Users ────────────────────────────────────────────────────────────────────

export async function getUserById(db: D1Database, id: string): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL')
    .bind(id).first<UserRow>()
}

export async function getUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL')
    .bind(email.toLowerCase()).first<UserRow>()
}

// One email can hold one account per role (see migration 0023). Login and the portal
// switcher need the full sibling set.
export async function listUsersByEmail(db: D1Database, email: string): Promise<UserRow[]> {
  const { results } = await db.prepare(
    'SELECT * FROM users WHERE email = ? AND deleted_at IS NULL ORDER BY created_at',
  ).bind(email.toLowerCase()).all<UserRow>()
  return results ?? []
}

export async function getUserByEmailAndRole(
  db: D1Database, email: string, role: Role,
): Promise<UserRow | null> {
  return db.prepare('SELECT * FROM users WHERE email = ? AND role = ? AND deleted_at IS NULL')
    .bind(email.toLowerCase(), role).first<UserRow>()
}

export async function countUsers(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>()
  return row?.n ?? 0
}

export interface CreateUserInput {
  role: Role
  email: string
  password_hash: string
  password_salt: string
  full_name?: string
  phone?: string | null
  address?: string | null
  lat?: number | null
  lng?: number | null
}

export async function createUser(db: D1Database, data: CreateUserInput): Promise<UserRow> {
  const id = uuid()
  await db.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, data.role, data.email.toLowerCase(), data.password_hash, data.password_salt,
    data.full_name ?? '', data.phone ?? null, data.address ?? null,
    data.lat ?? null, data.lng ?? null,
  ).run()

  // Seed the role-specific profile row so later edits are pure UPDATEs.
  if (data.role === 'pro') {
    await db.prepare('INSERT INTO pro_profiles (user_id) VALUES (?)').bind(id).run()
  } else if (data.role === 'realtor') {
    // Realtors start hidden: the account and paid tools work immediately,
    // but the public listing appears only once the profile is complete
    // (brokerage + service areas) — updateRealtorProfile flips it live.
    await db.prepare("INSERT INTO realtor_profiles (user_id, visibility) VALUES (?, 'hidden')").bind(id).run()
  }

  const user = await getUserById(db, id)
  if (!user) throw new Error('createUser: row not found after insert')
  return user
}

export async function updateUserProfile(
  db: D1Database,
  id: string,
  fields: Partial<Pick<UserRow, 'full_name' | 'phone' | 'address' | 'lat' | 'lng' | 'avatar_key'>>,
): Promise<void> {
  const sets: string[] = []
  const args: unknown[] = []
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    sets.push(`${k} = ?`)
    args.push(v)
  }
  if (!sets.length) return
  sets.push(`updated_at = ?`)
  args.push(nowIso(), id)
  await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...args).run()
}

export async function markEmailVerified(db: D1Database, id: string): Promise<void> {
  await db.prepare('UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?')
    .bind(nowIso(), nowIso(), id).run()
}

export async function setPassword(
  db: D1Database, id: string, hash: string, salt: string,
): Promise<void> {
  await db.prepare(
    'UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?',
  ).bind(hash, salt, nowIso(), id).run()
}

export async function setUserEmail(db: D1Database, id: string, email: string): Promise<void> {
  await db.prepare(
    'UPDATE users SET email = ?, email_verified_at = ?, updated_at = ? WHERE id = ?',
  ).bind(email.toLowerCase(), nowIso(), nowIso(), id).run()
}

export async function setUserStatus(
  db: D1Database, id: string, status: UserStatus, onlyFrom?: UserStatus[], excludeAdmin = false,
): Promise<boolean> {
  const limited = onlyFrom?.length
    ? ` AND status IN (${onlyFrom.map(() => '?').join(',')})`
    : ''
  const roleGuard = excludeAdmin ? ` AND role != 'admin'` : ''
  const res = await db.prepare(
    `UPDATE users SET status = ?, updated_at = ? WHERE id = ?${limited}${roleGuard}`,
  ).bind(status, nowIso(), id, ...(onlyFrom ?? [])).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Admin dossier shape. Keeps email_verified_at and drops credential material. */
export function adminAccountUser(user: UserRow): Omit<UserRow, 'password_hash' | 'password_salt' | 'apple_sub'> {
  const { password_hash: _hash, password_salt: _salt, apple_sub: _apple, ...safe } = user
  return safe
}

// ── Sessions ──────────────────────────────────────────────────────────────────

export async function createSession(
  db: D1Database, userId: string, tokenHash: string, expiresAt: string,
  meta?: { userAgent?: string | null; ip?: string | null },
): Promise<void> {
  await db.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(uuid(), userId, tokenHash, expiresAt, meta?.userAgent ?? null, meta?.ip ?? null).run()
}

/**
 * Portal switch / add-role session rotation in ONE D1 batch
 * (Dec 13): revoke the old session, issue the new one, and move
 * this install's push row to the new account together. These were
 * three serial database round trips in the switch request, on top
 * of a separate client DELETE /devices request before it. The push
 * statements are upsertPushDevice's exact claim (the token leaves
 * every other account in the same commit it joins this one), and
 * they ride only when the client handed a validated Expo token -
 * the website switch sends none and is unchanged.
 */
export async function rotateSession(
  db: D1Database,
  opts: {
    oldTokenHash: string | null
    userId: string
    tokenHash: string
    expiresAt: string
    meta?: { userAgent?: string | null; ip?: string | null }
    pushToken?: string | null
    pushPlatform?: 'ios' | 'android' | null
  },
): Promise<void> {
  const statements: D1PreparedStatement[] = []
  if (opts.oldTokenHash) {
    statements.push(db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(opts.oldTokenHash))
  }
  statements.push(
    db.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(uuid(), opts.userId, opts.tokenHash, opts.expiresAt, opts.meta?.userAgent ?? null, opts.meta?.ip ?? null),
  )
  if (opts.pushToken && opts.pushPlatform) {
    const now = nowIso()
    statements.push(
      db.prepare('DELETE FROM push_devices WHERE token = ? AND user_id != ?').bind(opts.pushToken, opts.userId),
      db.prepare(
        `INSERT INTO push_devices (id, user_id, token, platform, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, token) DO UPDATE SET platform = excluded.platform, updated_at = excluded.updated_at`,
      ).bind(uuid(), opts.userId, opts.pushToken, opts.pushPlatform, now, now),
    )
  }
  await db.batch(statements)
}

export async function setAuthProvider(db: D1Database, userId: string, provider: string): Promise<void> {
  await db.prepare('UPDATE users SET auth_provider = ?, updated_at = ? WHERE id = ?')
    .bind(provider, nowIso(), userId).run()
}

export async function getUserByAppleSub(db: D1Database, sub: string): Promise<UserRow | null> {
  const id = String(sub || '').trim()
  if (!id) return null
  return db.prepare('SELECT * FROM users WHERE apple_sub = ? AND deleted_at IS NULL')
    .bind(id).first<UserRow>()
}

export async function setAppleSub(db: D1Database, userId: string, sub: string): Promise<void> {
  await db.prepare('UPDATE users SET apple_sub = ?, updated_at = ? WHERE id = ?')
    .bind(sub, nowIso(), userId).run()
}

export async function listSessionsForUser(db: D1Database, userId: string) {
  const { results } = await db.prepare(
    'SELECT id, token_hash, expires_at, created_at, user_agent, ip FROM sessions WHERE user_id = ? ORDER BY created_at DESC',
  ).bind(userId).all<any>()
  return results ?? []
}

/** Most recently issued session among these accounts — last workspace they opened. */
export async function latestSessionUserId(db: D1Database, userIds: string[]): Promise<string | null> {
  const ids = [...new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean))]
  if (!ids.length) return null
  const row = await db.prepare(
    `SELECT user_id FROM sessions WHERE user_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 1`,
  ).bind(...ids).first<{ user_id: string }>()
  return row?.user_id || null
}

// Revoke every session for a user except the one whose token hash is kept (sign out other devices).
export async function deleteOtherSessions(db: D1Database, userId: string, keepTokenHash: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(userId, keepTokenHash).run()
}

/** Step 12 (CC-16): sliding renewal — extend one session's expiry. */
export async function extendSessionExpiry(db: D1Database, tokenHash: string, newExpiresAt: string): Promise<void> {
  await db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(newExpiresAt, tokenHash).run()
}

export async function getSessionByTokenHash(
  db: D1Database, tokenHash: string,
): Promise<{ id: string; user_id: string; expires_at: string; created_at: string } | null> {
  return db.prepare('SELECT id, user_id, expires_at, created_at FROM sessions WHERE token_hash = ?')
    .bind(tokenHash).first()
}

export async function deleteSessionByTokenHash(db: D1Database, tokenHash: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run()
}

export async function deleteSessionsForUser(db: D1Database, userId: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run()
}

export async function deactivateUserAccount(db: D1Database, userId: string): Promise<void> {
  await db.prepare("UPDATE users SET status = 'deactivated', deleted_at = ?, updated_at = ? WHERE id = ?")
    .bind(nowIso(), nowIso(), userId).run()
}

/** Staff removal. Does not deactivate the owner or an account that is already gone. */
export async function deactivateAdminAccount(db: D1Database, userId: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE users SET status = 'deactivated', deleted_at = ?, updated_at = ?
     WHERE id = ? AND role = 'admin' AND deleted_at IS NULL
       AND id NOT IN (SELECT user_id FROM admin_permissions WHERE is_owner = 1)`,
  ).bind(nowIso(), nowIso(), userId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function emailExists(db: D1Database, email: string): Promise<boolean> {
  return !!(await getUserByEmail(db, email))
}

export async function createWaitlistEntry(
  db: D1Database, d: { email: string; first_name?: string; last_name?: string; zip?: string; referral_code?: string },
): Promise<void> {
  await db.prepare(
    'INSERT INTO waitlist_entries (id, email, first_name, last_name, zip, referral_code) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(uuid(), d.email, d.first_name ?? null, d.last_name ?? null, d.zip ?? null, d.referral_code ?? null).run()
}

export async function createContactSubmission(
  db: D1Database, d: { user_id?: string; name?: string; email: string; subject?: string; message: string },
): Promise<void> {
  await db.prepare(
    'INSERT INTO contact_submissions (id, user_id, name, email, subject, message) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(uuid(), d.user_id ?? null, d.name ?? null, d.email, d.subject ?? null, d.message).run()
}

export async function setDeadlineDone(db: D1Database, id: string, done: boolean, realtorId: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE deadlines SET is_done = ?
     WHERE id = ?
       AND transaction_id IN (SELECT id FROM transactions WHERE realtor_id = ?)`,
  ).bind(done ? 1 : 0, id, realtorId).run()
  const ok = (res.meta?.changes ?? 0) > 0
  if (ok) {
    // The link runs both ways (#206): finishing a deadline finishes
    // its linked checklist steps, and un-finishing reopens them —
    // before this, un-marking reopened nothing and the two lists
    // disagreed forever.
    const dl = await db.prepare('SELECT transaction_id, kind FROM deadlines WHERE id = ?')
      .bind(id).first<any>()
    if (dl?.kind) {
      await db.prepare('UPDATE checklist_items SET is_complete = ? WHERE transaction_id = ? AND kind = ? AND is_complete = ?')
        .bind(done ? 1 : 0, dl.transaction_id, dl.kind, done ? 0 : 1).run()
    }
  }
  return ok
}

export async function updateTransactionStatus(
  db: D1Database, id: string, status: string, realtorId: string,
): Promise<boolean> {
  const allowed = ['active', 'closed', 'cancelled']
  if (!allowed.includes(status)) return false
  const at = nowIso()
  const res = await db.prepare(
    `UPDATE transactions SET
       status_changed_at = CASE WHEN status <> ? THEN ? ELSE status_changed_at END,
       status = ?, updated_at = ? WHERE id = ? AND realtor_id = ?`,
  ).bind(status, at, status, at, id, realtorId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function deleteClientForRealtor(db: D1Database, id: string, realtorId: string): Promise<boolean> {
  const client = await getClient(db, id)
  if (!client || client.realtor_id !== realtorId) return false
  await db.batch([
    db.prepare('UPDATE transactions SET client_id = NULL WHERE client_id = ?').bind(id),
    db.prepare('DELETE FROM clients WHERE id = ? AND realtor_id = ?').bind(id, realtorId),
  ])
  return true
}

export async function deleteExpiredSessions(db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowIso()).run()
}

/**
 * Round 2: remove push devices whose user has no live session
 * anywhere. Push rows are keyed by user, not session, so without
 * this they outlive every sign-out-by-expiry and keep receiving
 * pushes indefinitely. Conservative by construction: a user with
 * ANY unexpired session (app or website — one shared table) keeps
 * every device. Returns how many users were cleaned.
 */
export async function deletePushDevicesWithoutLiveSession(db: D1Database): Promise<number> {
  const now = nowIso()
  const { results } = await db.prepare(
    `SELECT DISTINCT p.user_id AS user_id FROM push_devices p
     WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = p.user_id AND s.expires_at >= ?)`,
  ).bind(now).all<any>()
  const ids = (results ?? []).map((r: any) => r.user_id).filter(Boolean)
  for (const uid of ids) {
    await db.prepare('DELETE FROM push_devices WHERE user_id = ?').bind(uid).run()
  }
  return ids.length
}

/** Soft-delete temp demo accounts whose 48h window has ended; wipe their sessions. */
export async function purgeExpiredTempLogins(db: D1Database): Promise<number> {
  const now = nowIso()
  const { results } = await db.prepare(
    'SELECT user_id FROM temp_logins WHERE expires_at < ?',
  ).bind(now).all<{ user_id: string }>()
  return purgeTempLoginUsers(db, (results ?? []).map((r) => r.user_id))
}

/** Production hard scrub: remove EVERY temp-login account (not only expired). */
export async function purgeAllTempLogins(db: D1Database): Promise<number> {
  const { results } = await db.prepare('SELECT user_id FROM temp_logins').all<{ user_id: string }>()
  return purgeTempLoginUsers(db, (results ?? []).map((r) => r.user_id))
}

async function purgeTempLoginUsers(db: D1Database, ids: string[]): Promise<number> {
  for (const userId of ids) {
    await deleteSessionsForUser(db, userId)
    await deactivateUserAccount(db, userId)
    await db.prepare('DELETE FROM temp_logins WHERE user_id = ?').bind(userId).run()
  }
  return ids.length
}

/**
 * Seeded demo portal emails with published passwords. Blocked in production login
 * (personal admins like rocco@workinpros.demo are NOT in this list).
 */
export const BLOCKED_DEMO_LOGIN_EMAILS = new Set([
  'admin@workinpros.demo',
  'owner@workinpros.demo',
  'pro@workinpros.demo',
  'realtor@workinpros.demo',
  'demo.admin@example.com',
  'demo.owner@example.com',
  'demo.pro@example.com',
  'demo.realtor@example.com',
  'temp.admin@workinpros.demo',
  // temp.owner / temp.pro / temp.realtor are gated by temp_logins.expires_at instead
  // so 48-hour walkthrough accounts can be seeded without staying permanently open.
])

/** Deactivate known seeded demo accounts (sessions wiped). Safe to re-run. */
export async function deactivateBlockedDemoAccounts(db: D1Database): Promise<number> {
  let n = 0
  for (const email of BLOCKED_DEMO_LOGIN_EMAILS) {
    const { results } = await db.prepare(
      "SELECT id FROM users WHERE email = ? AND status = 'active' AND deleted_at IS NULL",
    ).bind(email).all<{ id: string }>()
    for (const row of results ?? []) {
      await deleteSessionsForUser(db, row.id)
      await deactivateUserAccount(db, row.id)
      n++
    }
  }
  return n
}

/** Returns expires_at ISO if this user is a temp login; null otherwise. */
export async function getTempLoginExpiry(db: D1Database, userId: string): Promise<string | null> {
  const row = await db.prepare('SELECT expires_at FROM temp_logins WHERE user_id = ?')
    .bind(userId).first<{ expires_at: string }>()
  return row?.expires_at ?? null
}

// ── Two-factor auth (email codes) ──────────────────────────────────────────────

export async function setTwofaEnabled(db: D1Database, userId: string, enabled: boolean): Promise<void> {
  await db.prepare('UPDATE users SET twofa_enabled = ?, updated_at = ? WHERE id = ?')
    .bind(enabled ? 1 : 0, nowIso(), userId).run()
}

export interface TwofaRow {
  id: string; user_id: string; code_hash: string; token_hash: string | null
  purpose: 'login' | 'enable' | 'credentials'; attempts: number; expires_at: string; used_at: string | null
}

// Create a 2FA code row. Login codes carry a token_hash (the pending-login ticket);
// enable / credentials codes don't. Any earlier unused codes of the same purpose are
// invalidated so only the latest emailed code works.
export async function createTwofaCode(
  db: D1Database,
  d: { user_id: string; code_hash: string; token_hash?: string | null; purpose: 'login' | 'enable' | 'credentials'; expires_at: string },
): Promise<void> {
  // p454 (audit 65): resending a code must NOT reset the wrong-guess
  // counter -- carry the previous row's attempts into the new row, or
  // guesses could continue forever across resends.
  const prior = await db.prepare(
    "SELECT attempts FROM twofa_codes WHERE user_id = ? AND purpose = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1",
  ).bind(d.user_id, d.purpose).first<{ attempts: number }>()
  await db.prepare("UPDATE twofa_codes SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL")
    .bind(nowIso(), d.user_id, d.purpose).run()
  await db.prepare(
    'INSERT INTO twofa_codes (id, user_id, code_hash, token_hash, purpose, expires_at, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(uuid(), d.user_id, d.code_hash, d.token_hash ?? null, d.purpose, d.expires_at, prior?.attempts ?? 0).run()
}

export async function getLatestTwofaCredentialsCode(db: D1Database, userId: string): Promise<TwofaRow | null> {
  return db.prepare(
    "SELECT * FROM twofa_codes WHERE user_id = ? AND purpose = 'credentials' AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
  ).bind(userId, nowIso()).first<TwofaRow>()
}

export async function getTwofaByTokenHash(db: D1Database, tokenHash: string): Promise<TwofaRow | null> {
  return db.prepare(
    "SELECT * FROM twofa_codes WHERE token_hash = ? AND purpose = 'login' AND used_at IS NULL AND expires_at > ?",
  ).bind(tokenHash, nowIso()).first<TwofaRow>()
}

export async function getLatestTwofaEnableCode(db: D1Database, userId: string): Promise<TwofaRow | null> {
  return db.prepare(
    "SELECT * FROM twofa_codes WHERE user_id = ? AND purpose = 'enable' AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
  ).bind(userId, nowIso()).first<TwofaRow>()
}

export async function bumpTwofaAttempts(db: D1Database, id: string): Promise<number> {
  const row = await db.prepare(
    'UPDATE twofa_codes SET attempts = attempts + 1 WHERE id = ? AND used_at IS NULL RETURNING attempts',
  ).bind(id).first<{ attempts: number }>()
  return row?.attempts ?? 999
}

/** Atomic consumption: exactly one caller wins a code. */
export async function markTwofaUsed(db: D1Database, id: string): Promise<boolean> {
  const r = await db.prepare('UPDATE twofa_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
    .bind(nowIso(), id).run()
  return (r.meta?.changes ?? 0) === 1
}

export async function updateTwofaCodeHash(db: D1Database, id: string, codeHash: string): Promise<void> {
  // p454 (audit 65): the login-code resend path used to zero the guess
  // counter here. The hash changes; the attempts stay.
  await db.prepare('UPDATE twofa_codes SET code_hash = ? WHERE id = ?').bind(codeHash, id).run()
}

// ── Pre-registration signup codes (verify the email BEFORE the account exists) ──

export interface SignupCodeRow {
  id: string; email: string; code_hash: string; token_hash: string
  attempts: number; verified_at: string | null; consumed_at: string | null; expires_at: string
}

export async function createSignupCode(
  db: D1Database, email: string, codeHash: string, tokenHash: string, expiresAt: string,
  pending = false,
): Promise<string> {
  const id = uuid()
  // A pending row is stored consumed so it cannot verify, and cannot replace the
  // previous code, until the email has actually been sent.
  await db.prepare(
    `INSERT INTO signup_codes (id, email, code_hash, token_hash, expires_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(id, email.toLowerCase(), codeHash, tokenHash, expiresAt, pending ? nowIso() : null).run()
  return id
}

/**
 * One claim per address. The upsert is a single statement, so overlapping
 * requests cannot all win the one-minute cooldown.
 */
export async function claimSignupCodeSend(
  db: D1Database, email: string, nowMs: number, cooldownMs: number,
): Promise<{ won: true; claimedAt: number } | { won: false; retryAfter: number }> {
  const claimedAt = nowMs
  const res = await db.prepare(
    `INSERT INTO signup_code_claims (email, claimed_at) VALUES (?, ?)
     ON CONFLICT(email) DO UPDATE SET claimed_at = excluded.claimed_at
     WHERE signup_code_claims.claimed_at <= ?`,
  ).bind(email.toLowerCase(), claimedAt, nowMs - cooldownMs).run()
  if (Number(res.meta?.changes ?? 0) > 0) return { won: true, claimedAt }
  const row = await db.prepare(
    'SELECT claimed_at FROM signup_code_claims WHERE email = ?',
  ).bind(email.toLowerCase()).first<{ claimed_at: number }>()
  const retryAfter = Math.max(1, Math.ceil((Number(row?.claimed_at ?? nowMs) + cooldownMs - Date.now()) / 1000))
  return { won: false, retryAfter }
}

/** Drop only this attempt's claim so a failed send can be retried. */
export async function releaseSignupCodeClaim(
  db: D1Database, email: string, claimedAt: number,
): Promise<void> {
  await db.prepare(
    'DELETE FROM signup_code_claims WHERE email = ? AND claimed_at = ?',
  ).bind(email.toLowerCase(), claimedAt).run()
}

/**
 * Publish the code that was just emailed and retire every other open code.
 * One batch, so a second request cannot consume the code this send just issued.
 */
export async function activateSignupCode(
  db: D1Database, email: string, keepId: string,
): Promise<void> {
  const now = nowIso()
  await db.batch([
    db.prepare(
      `UPDATE signup_codes SET consumed_at = ?
       WHERE email = ? AND consumed_at IS NULL AND id != ?`,
    ).bind(now, email.toLowerCase(), keepId),
    db.prepare(
      'UPDATE signup_codes SET consumed_at = NULL WHERE id = ?',
    ).bind(keepId),
  ])
}

/**
 * Atomic per-key counter. A conflicting request either takes the next count
 * or changes nothing once the window's maximum is already taken.
 */
export async function claimRateLimitBucket(
  db: D1Database, id: string, max: number, windowMs: number, nowMs: number,
): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  const resetAt = nowMs + windowMs
  const row = await db.prepare(
    `INSERT INTO rate_limit_buckets (id, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET
       count = CASE WHEN rate_limit_buckets.reset_at <= ? THEN 1 ELSE rate_limit_buckets.count + 1 END,
       reset_at = CASE WHEN rate_limit_buckets.reset_at <= ? THEN excluded.reset_at ELSE rate_limit_buckets.reset_at END
     WHERE rate_limit_buckets.reset_at <= ? OR rate_limit_buckets.count < ?
     RETURNING count, reset_at`,
  ).bind(id, resetAt, nowMs, nowMs, nowMs, max).first<{ count: number; reset_at: number }>()
  if (row) return { ok: true }
  const current = await db.prepare(
    'SELECT reset_at FROM rate_limit_buckets WHERE id = ?',
  ).bind(id).first<{ reset_at: number }>()
  const retryAfter = Math.max(1, Math.ceil((Number(current?.reset_at ?? resetAt) - Date.now()) / 1000))
  return { ok: false, retryAfter }
}

export async function getLatestSignupCode(db: D1Database, email: string): Promise<SignupCodeRow | null> {
  return db.prepare(
    'SELECT * FROM signup_codes WHERE email = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
  ).bind(email.toLowerCase(), nowIso()).first<SignupCodeRow>()
}

export async function bumpSignupAttempts(db: D1Database, id: string): Promise<number> {
  await db.prepare('UPDATE signup_codes SET attempts = attempts + 1 WHERE id = ?').bind(id).run()
  const row = await db.prepare('SELECT attempts FROM signup_codes WHERE id = ?').bind(id).first<{ attempts: number }>()
  return row?.attempts ?? 0
}

// Marks the code verified and binds the fresh signup token that /auth/register will present.
export async function markSignupVerified(db: D1Database, id: string, tokenHash: string): Promise<void> {
  await db.prepare('UPDATE signup_codes SET verified_at = ?, token_hash = ?, attempts = 0 WHERE id = ?')
    .bind(nowIso(), tokenHash, id).run()
}

// A verified, unexpired, unconsumed signup token proves the email for /auth/register.
export async function getVerifiedSignupByTokenHash(db: D1Database, tokenHash: string): Promise<SignupCodeRow | null> {
  return db.prepare(
    'SELECT * FROM signup_codes WHERE token_hash = ? AND verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at > ?',
  ).bind(tokenHash, nowIso()).first<SignupCodeRow>()
}

/** p453 (audit 216): the verified proof for FINISHING a held signup.
 *  Same row as getVerifiedSignupByTokenHash but WITHOUT the code's
 *  10-minute expiry: the expiry gates guessing/verifying the code, and
 *  the token itself is a 256-bit secret issued only after verification.
 *  A held signup that already proved its email must not lose its
 *  account because the payer read the terms for 11 minutes. Only the
 *  held-signup doors (checkout + completion) use this, and only while
 *  the hold itself is inside its own 24-hour life. */
export async function getVerifiedSignupProofForHeldSignup(db: D1Database, tokenHash: string): Promise<SignupCodeRow | null> {
  return db.prepare(
    'SELECT * FROM signup_codes WHERE token_hash = ? AND verified_at IS NOT NULL AND consumed_at IS NULL',
  ).bind(tokenHash).first<SignupCodeRow>()
}

export async function consumeSignupCode(db: D1Database, id: string): Promise<void> {
  await db.prepare('UPDATE signup_codes SET consumed_at = ? WHERE id = ?').bind(nowIso(), id).run()
}

// ── Email / reset tokens ───────────────────────────────────────────────────────

export async function createEmailToken(
  db: D1Database, userId: string, tokenHash: string, purpose: 'verify' | 'reset', expiresAt: string,
): Promise<void> {
  await db.prepare(
    'INSERT INTO email_tokens (id, user_id, token_hash, purpose, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(uuid(), userId, tokenHash, purpose, expiresAt).run()
}

export async function consumeEmailToken(
  db: D1Database, tokenHash: string, purpose: 'verify' | 'reset',
): Promise<{ user_id: string } | null> {
  // Single conditional UPDATE — atomic, so two concurrent requests with the same
  // token can never both consume it (the old SELECT-then-UPDATE had that race).
  const row = await db.prepare(
    `UPDATE email_tokens SET used_at = ?
     WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?
     RETURNING user_id`,
  ).bind(nowIso(), tokenHash, purpose, nowIso()).first<{ user_id: string }>()
  return row ? { user_id: row.user_id } : null
}

// ── Social multi-role selection tickets (Google + Apple web) ─────────────────
// Issued only after the provider has already verified the email. The raw
// ticket stays in an HttpOnly cookie; D1 stores the hash. accounts_json maps
// allowed role → user id. The browser never supplies the email or the user
// id. The provider column pins a ticket to the provider that issued it.

export async function insertOauthRoleTicket(
  db: D1Database,
  row: {
    tokenHash: string
    provider: 'google' | 'apple'
    googleSub: string | null
    appleSub: string | null
    emailHash: string
    accountsJson: string
    nextPath: string | null
    expiresAt: string
  },
): Promise<void> {
  await db.prepare(
    `INSERT INTO oauth_role_tickets
      (id, token_hash, provider, google_sub, apple_sub, email_hash, accounts_json, next_path, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    uuid(), row.tokenHash, row.provider, row.googleSub, row.appleSub,
    row.emailHash, row.accountsJson, row.nextPath, row.expiresAt,
  ).run()
}

export interface OauthRoleTicketRow {
  accounts_json: string
  next_path: string | null
  email_hash: string
  provider: string
  google_sub: string | null
  apple_sub: string | null
  expires_at: string
  used_at: string | null
}

export async function getOauthRoleTicketByHash(
  db: D1Database, tokenHash: string,
): Promise<OauthRoleTicketRow | null> {
  return db.prepare(
    `SELECT accounts_json, next_path, email_hash, provider, google_sub, apple_sub, expires_at, used_at
     FROM oauth_role_tickets WHERE token_hash = ?`,
  ).bind(tokenHash).first<OauthRoleTicketRow>()
}

/** Atomic single-use consume. A second call, or an expired row, returns null. */
export async function consumeOauthRoleTicket(
  db: D1Database, tokenHash: string,
): Promise<Pick<OauthRoleTicketRow, 'accounts_json' | 'next_path' | 'email_hash' | 'provider' | 'google_sub' | 'apple_sub'> | null> {
  return db.prepare(
    `UPDATE oauth_role_tickets SET used_at = ?
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING accounts_json, next_path, email_hash, provider, google_sub, apple_sub`,
  ).bind(nowIso(), tokenHash, nowIso()).first()
}

/** Invalidate all outstanding unused tokens of a purpose (e.g. before issuing a new reset link). */
export async function invalidateEmailTokens(
  db: D1Database, userId: string, purpose: 'verify' | 'reset',
): Promise<void> {
  await db.prepare(
    'UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL',
  ).bind(nowIso(), userId, purpose).run()
}

// ════════════════════════════════════════════════════════════════════════════
// Marketplace (modules 2,3,4,5,6)
// ════════════════════════════════════════════════════════════════════════════

// ── Posting throttle (durable per-user post log; survives deletes) ─────────────
// Records every project / quick-job creation. Deleting the post never removes its
// event, so deleting can't be used to dodge the hourly posting limit.
export async function recordPostEvent(
  db: D1Database, userId: string, kind: 'project' | 'quick_job',
): Promise<void> {
  await db.prepare('INSERT INTO post_events (id, user_id, kind) VALUES (?, ?, ?)')
    .bind(uuid(), userId, kind).run()
}

// Count of a user's posts of `kind` since `sinceIso`, plus the oldest one in that
// window (used to tell the caller when the cooldown frees up).
export async function postThrottleStatus(
  db: D1Database, userId: string, kind: 'project' | 'quick_job', sinceIso: string,
): Promise<{ count: number; oldest: string | null }> {
  const row = await db.prepare(
    'SELECT COUNT(*) n, MIN(created_at) oldest FROM post_events WHERE user_id = ? AND kind = ? AND created_at >= ?',
  ).bind(userId, kind, sinceIso).first<{ n: number; oldest: string | null }>()
  return { count: row?.n ?? 0, oldest: row?.oldest ?? null }
}

// ── Projects ─────────────────────────────────────────────────────────────────

export interface CreateProjectInput {
  owner_id: string
  on_behalf_of_client_id?: string | null
  title: string
  description?: string
  category?: string
  budget_min_cents?: number | null
  budget_max_cents?: number | null
  timeline?: string | null
  address?: string | null
  lat?: number | null
  lng?: number | null
  photo_keys?: string[]
  questionnaire_json?: Record<string, unknown> | string
}

export async function createProject(db: D1Database, data: CreateProjectInput): Promise<ProjectRow> {
  const id = uuid()
  const qJson = typeof data.questionnaire_json === 'string'
    ? data.questionnaire_json
    : JSON.stringify(data.questionnaire_json ?? {})
  await db.prepare(
    `INSERT INTO projects
       (id, owner_id, on_behalf_of_client_id, title, description, category,
        budget_min_cents, budget_max_cents, timeline, address, lat, lng, photo_keys, questionnaire_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, data.owner_id, data.on_behalf_of_client_id ?? null, data.title, data.description ?? '',
    // p419: every project door (post, inspection, sim) stores the current name.
    renamedServiceName(data.category ?? ''), data.budget_min_cents ?? null, data.budget_max_cents ?? null,
    data.timeline ?? null, data.address ?? null, data.lat ?? null, data.lng ?? null,
    JSON.stringify(data.photo_keys ?? []), qJson,
  ).run()
  const row = await getProjectById(db, id)
  if (!row) throw new Error('createProject: not found after insert')
  return row
}

export async function getProjectById(db: D1Database, id: string): Promise<ProjectRow | null> {
  return db.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first<ProjectRow>()
}

export async function listProjectsByOwner(
  db: D1Database, ownerId: string, status?: string,
): Promise<(ProjectRow & { quote_count: number })[]> {
  const countSub = "(SELECT COUNT(*) FROM quotes q WHERE q.project_id = p.id AND q.status = 'sent')"
  const sql = status
    ? `SELECT p.*, ${countSub} AS quote_count FROM projects p WHERE owner_id = ? AND status = ? ORDER BY created_at DESC LIMIT 200`
    : `SELECT p.*, ${countSub} AS quote_count FROM projects p WHERE owner_id = ? ORDER BY created_at DESC LIMIT 200`
  const args = status ? [ownerId, status] : [ownerId]
  const { results } = await db.prepare(sql).bind(...args).all<ProjectRow & { quote_count: number }>()
  return results ?? []
}

export async function updateProject(
  db: D1Database, id: string, ownerId: string, fields: Partial<Pick<ProjectRow,
    'title' | 'description' | 'category' | 'budget_min_cents' | 'budget_max_cents' |
    'timeline' | 'address' | 'lat' | 'lng' | 'photo_keys' | 'status'>>,
): Promise<boolean> {
  const sets: string[] = []
  const args: unknown[] = []
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    sets.push(`${k} = ?`)
    args.push(k === 'category' && typeof v === 'string' ? renamedServiceName(v) : v)
  }
  if (!sets.length) return true
  sets.push('updated_at = ?')
  args.push(nowIso(), id, ownerId)
  const res = await db.prepare(
    `UPDATE projects SET ${sets.join(', ')}
     WHERE id = ? AND owner_id = ? AND status IN ('open', 'quoted')`,
  ).bind(...args).run()
  return Number(res.meta?.changes ?? 0) > 0
}

export async function setProjectStatus(
  db: D1Database, id: string, status: ProjectStatus,
): Promise<void> {
  await db.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
    .bind(status, nowIso(), id).run()
}

// Hard-delete a project and its quotes only while it is still open. The status is
// checked inside the delete so a quote accepted between the route's read and this
// write is not wiped out from under its booking.
export async function deleteProjectCascade(db: D1Database, projectId: string, ownerId: string): Promise<boolean> {
  const res = await db.batch([
    db.prepare(
      `DELETE FROM quotes WHERE project_id = ?
       AND EXISTS (
         SELECT 1 FROM projects
         WHERE id = ? AND owner_id = ? AND status IN ('open', 'quoted')
       )`,
    ).bind(projectId, projectId, ownerId),
    db.prepare(
      `DELETE FROM projects WHERE id = ? AND owner_id = ? AND status IN ('open', 'quoted')`,
    ).bind(projectId, ownerId),
  ])
  return Number(res[1]?.meta?.changes ?? 0) > 0
}

// ── Leads (pro feed over open projects, module 3) ─────────────────────────────

export interface LeadFilters {
  category?: string
  minBudgetCents?: number
  hasPhotos?: boolean
  postedToday?: boolean
  bbox?: { minLat: number; maxLat: number; minLng: number; maxLng: number }
  /** Candidate cap (default 200). Text search passes a wider net so its
   *  total reflects every match, not just the newest 200. */
  limit?: number
  /** Keyset cursor (#122): the (created_at, id) of the last row of the
   *  previous chunk — the next chunk is strictly older. */
  cursor?: { createdAt: string; id: string }
}

export async function listOpenProjects(db: D1Database, f: LeadFilters): Promise<ProjectRow[]> {
  // 'quoted' projects are still accepting quotes — hiding them after the first quote
  // starved every other pro of the lead.
  // p449 (audit C12/122): the owner must be a live account -- a suspended
  // or deleted owner's jobs used to keep feeding the board.
  const where: string[] = ["projects.status IN ('open','quoted')",
    "EXISTS (SELECT 1 FROM users o WHERE o.id = projects.owner_id AND o.status = 'active' AND o.deleted_at IS NULL)"]
  const args: unknown[] = []
  // #135: a project past its 30 days never feeds Leads, even in the
  // window before the hourly expiry job stamps the close.
  where.push('projects.created_at > ?')
  args.push(new Date(Date.now() - PROJECT_TTL_MS).toISOString())
  if (f.category) { where.push('projects.category = ?'); args.push(f.category) }
  if (f.minBudgetCents != null) {
    where.push('(projects.budget_max_cents IS NULL OR projects.budget_max_cents >= ?)'); args.push(f.minBudgetCents)
  }
  if (f.hasPhotos) where.push("projects.photo_keys != '[]'")
  if (f.postedToday) { where.push('projects.created_at >= ?'); args.push(startOfTodayIso()) }
  if (f.bbox) {
    where.push('projects.lat BETWEEN ? AND ? AND projects.lng BETWEEN ? AND ?')
    args.push(f.bbox.minLat, f.bbox.maxLat, f.bbox.minLng, f.bbox.maxLng)
  }
  if (f.cursor) {
    where.push('(projects.created_at < ? OR (projects.created_at = ? AND projects.id < ?))')
    args.push(f.cursor.createdAt, f.cursor.createdAt, f.cursor.id)
  }
  const sql = `SELECT projects.* FROM projects WHERE ${where.join(' AND ')} ORDER BY projects.created_at DESC, projects.id DESC LIMIT ?`
  const { results } = await db.prepare(sql).bind(...args, f.limit ?? 200).all<ProjectRow>()
  return results ?? []
}

/** #122: EVERY open project matching the SQL-side filters, walked in
 *  keyset chunks of 1,000 — the feed's in-memory trade/distance
 *  filtering then sees the whole pool, so no matching job is cut by
 *  an arbitrary newest-N cap and the feed's total is honest. The
 *  50,000-row stop is a runaway guard, far past any real market. */
export async function listAllOpenProjects(
  db: D1Database, f: Omit<LeadFilters, 'limit' | 'cursor'>,
): Promise<ProjectRow[]> {
  const PAGE = 1000
  const CAP = 50_000
  const out: ProjectRow[] = []
  let cursor: { createdAt: string; id: string } | undefined
  for (;;) {
    const page = await listOpenProjects(db, { ...f, limit: PAGE, cursor })
    out.push(...page)
    if (page.length < PAGE || out.length >= CAP) return out
    const last = page[page.length - 1]
    cursor = { createdAt: last.created_at, id: last.id }
  }
}

function startOfTodayIso(): string {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  return d.toISOString().replace(/\.\d+Z$/, '.000Z')
}

export async function getLeadPreferences(db: D1Database, proId: string) {
  return db.prepare('SELECT * FROM lead_preferences WHERE pro_id = ?').bind(proId).first<{
    pro_id: string; categories: string; max_distance_mi: number | null
    min_budget_cents: number | null; min_rating: number | null; updated_at: string
  }>()
}

export async function saveLeadPreferences(
  db: D1Database, proId: string,
  p: { categories: string[]; max_distance_mi?: number | null; min_budget_cents?: number | null; min_rating?: number | null },
): Promise<void> {
  await db.prepare(
    `INSERT INTO lead_preferences (pro_id, categories, max_distance_mi, min_budget_cents, min_rating, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(pro_id) DO UPDATE SET
       categories = excluded.categories, max_distance_mi = excluded.max_distance_mi,
       min_budget_cents = excluded.min_budget_cents, min_rating = excluded.min_rating,
       updated_at = excluded.updated_at`,
  ).bind(
    proId, JSON.stringify(p.categories), p.max_distance_mi ?? null,
    p.min_budget_cents ?? null, p.min_rating ?? null, nowIso(),
  ).run()
}

// ── Saved leads (pro bookmarks) ───────────────────────────────────────────────

export async function listSavedLeadIds(db: D1Database, proId: string): Promise<string[]> {
  const { results } = await db.prepare('SELECT project_id FROM saved_leads WHERE pro_id = ?')
    .bind(proId).all<{ project_id: string }>()
  return (results ?? []).map((r) => r.project_id)
}

export async function listSavedLeads(db: D1Database, proId: string) {
  // Only projects still worth bidding on: once a lead is booked, completed, or
  // cancelled it silently drops off the saved list (it can't be quoted anymore).
  const { results } = await db.prepare(
    `SELECT sl.note, sl.created_at AS saved_at, p.*
     FROM saved_leads sl
     JOIN projects p ON p.id = sl.project_id
     WHERE sl.pro_id = ? AND p.status IN ('open', 'quoted')
     ORDER BY sl.created_at DESC`,
  ).bind(proId).all<any>()
  return results ?? []
}

export async function saveLeadBookmark(
  db: D1Database, proId: string, projectId: string, note?: string | null,
): Promise<void> {
  await db.prepare(
    `INSERT INTO saved_leads (pro_id, project_id, note, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(pro_id, project_id) DO UPDATE SET note = COALESCE(excluded.note, saved_leads.note)`,
  ).bind(proId, projectId, note ?? null, nowIso()).run()
}

export async function unsaveLeadBookmark(db: D1Database, proId: string, projectId: string): Promise<void> {
  await db.prepare('DELETE FROM saved_leads WHERE pro_id = ? AND project_id = ?')
    .bind(proId, projectId).run()
}

export async function updateSavedLeadNote(
  db: D1Database, proId: string, projectId: string, note: string | null,
): Promise<void> {
  await db.prepare('UPDATE saved_leads SET note = ? WHERE pro_id = ? AND project_id = ?')
    .bind(note, proId, projectId).run()
}

// ── Quotes (module 4) ─────────────────────────────────────────────────────────

export async function createQuote(
  db: D1Database,
  data: { project_id: string; pro_id: string; amount_cents: number; message?: string; available_dates?: string[] },
): Promise<QuoteRow | null> {
  const id = uuid()
  // p449 (audit C7/117): the INSERT itself checks the project is still
  // accepting quotes -- an accept/cancel landing between the route's
  // read and this write can no longer leave a live quote on a dead job.
  const ins = await db.prepare(
    `INSERT INTO quotes (id, project_id, pro_id, amount_cents, message, available_dates)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM projects WHERE id = ? AND status IN ('open', 'quoted')
     )`,
  ).bind(id, data.project_id, data.pro_id, data.amount_cents, data.message ?? null,
    JSON.stringify(data.available_dates ?? []), data.project_id).run()
  if (Number(ins.meta?.changes ?? 0) !== 1) return null
  // First quote moves the project open → quoted.
  await db.prepare("UPDATE projects SET status = 'quoted', updated_at = ? WHERE id = ? AND status = 'open'")
    .bind(nowIso(), data.project_id).run()
  const row = await getQuoteById(db, id)
  if (!row) throw new Error('createQuote: not found after insert')
  return row
}

export async function getQuoteById(db: D1Database, id: string): Promise<QuoteRow | null> {
  return db.prepare('SELECT * FROM quotes WHERE id = ?').bind(id).first<QuoteRow>()
}

export async function listQuotesForProject(db: D1Database, projectId: string): Promise<QuoteRow[]> {
  const { results } = await db.prepare('SELECT * FROM quotes WHERE project_id = ? ORDER BY created_at DESC')
    .bind(projectId).all<QuoteRow>()
  return results ?? []
}

/** Batch quote counts + whether this pro already quoted (avoids N+1 on leads feed). */
export async function quoteStatsForProjects(
  db: D1Database, projectIds: string[], proId: string,
): Promise<Map<string, { quoteCount: number; iQuoted: boolean }>> {
  const out = new Map<string, { quoteCount: number; iQuoted: boolean }>()
  for (const id of projectIds) out.set(id, { quoteCount: 0, iQuoted: false })
  if (!projectIds.length) return out
  // D1 bind limits — chunk (chunks read together, folded in chunk order).
  const chunk = 80
  const slices: string[][] = []
  for (let i = 0; i < projectIds.length; i += chunk) slices.push(projectIds.slice(i, i + chunk))
  const chunkRows = await Promise.all(slices.map(async (slice) => {
    const ph = slice.map(() => '?').join(',')
    const { results } = await db.prepare(
      `SELECT project_id, pro_id, status FROM quotes
       WHERE project_id IN (${ph}) AND status != 'withdrawn'`,
    ).bind(...slice).all<{ project_id: string; pro_id: string; status: string }>()
    return results ?? []
  }))
  for (const results of chunkRows) {
    for (const r of results) {
      const cur = out.get(r.project_id) ?? { quoteCount: 0, iQuoted: false }
      if (r.status === 'sent' || r.status === 'accepted') cur.quoteCount++
      // Dec 16 audit: iQuoted drives the exact-address reveal, so only
      // a LIVE quote counts — declined used to keep the address.
      if (r.pro_id === proId && (r.status === 'sent' || r.status === 'accepted')) cur.iQuoted = true
      out.set(r.project_id, cur)
    }
  }
  return out
}

/** Batch user roles for lead feed owner badges. */
export async function userRolesByIds(
  db: D1Database, ids: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!ids.length) return out
  const chunk = 80
  const slices: string[][] = []
  for (let i = 0; i < ids.length; i += chunk) slices.push(ids.slice(i, i + chunk))
  const chunkRows = await Promise.all(slices.map(async (slice) => {
    const ph = slice.map(() => '?').join(',')
    const { results } = await db.prepare(
      `SELECT id, role FROM users WHERE id IN (${ph})`,
    ).bind(...slice).all<{ id: string; role: string }>()
    return results ?? []
  }))
  for (const results of chunkRows) {
    for (const r of results) out.set(r.id, r.role)
  }
  return out
}

/** Recent duplicate project post (same owner + category + address within 24h). */
export async function findRecentDuplicateProject(
  db: D1Database, ownerId: string, category: string, address: string | null,
): Promise<string | null> {
  if (!address?.trim()) return null
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const row = await db.prepare(
    `SELECT id FROM projects
     WHERE owner_id = ? AND lower(category) = lower(?) AND address = ?
       AND status NOT IN ('cancelled', 'completed')
       AND created_at >= ?
     LIMIT 1`,
  ).bind(ownerId, category, address.trim(), since).first<{ id: string }>()
  return row?.id ?? null
}

// Quotes enriched with the pro's public identity for the owner's comparison cockpit.
// p436: completed jobs ride this same query for the canonical badge; no per-quote query.
// Dec 17: withdrawn rows never reach the owner -- the pro took that
// price back, and a corrected quote (0108) is the only row of theirs
// the owner sees. Declined stays: the owner made that call.
export interface QuoteWithPro extends QuoteRow {
  message_count: number
  last_message_at: string | null
  pro_name: string
  pro_rating: number
  pro_rating_count: number
  pro_jobs_completed: number
  pro_logo_key: string | null
  pro_zip: string | null
  pro_years: number | null
  pro_verified_status: string | null
  pro_categories: string | null
}
export async function listQuotesForProjectWithPro(
  db: D1Database, projectId: string,
): Promise<QuoteWithPro[]> {
  const { results } = await db.prepare(
    `SELECT q.*, COALESCE(NULLIF(pp.business_name, ''), u.full_name) AS pro_name,
            COALESCE(pp.avg_rating, 0) AS pro_rating, COALESCE(pp.rating_count, 0) AS pro_rating_count,
            (SELECT COUNT(*) FROM bookings bk WHERE bk.pro_id = q.pro_id AND bk.status = 'completed') AS pro_jobs_completed,
            COALESCE(NULLIF(pp.logo_key, ''), u.avatar_key) AS pro_logo_key,
            pp.service_area_zip AS pro_zip,
            pp.years_in_business AS pro_years,
            pp.verified_status AS pro_verified_status,
            pp.categories AS pro_categories,
            (SELECT COUNT(*) FROM messages m JOIN conversations c2 ON c2.id = m.conversation_id
              WHERE c2.project_id = q.project_id
                AND ((c2.participant_a = q.pro_id AND c2.participant_b = p.owner_id)
                  OR (c2.participant_a = p.owner_id AND c2.participant_b = q.pro_id))) AS message_count,
            (SELECT MAX(m.created_at) FROM messages m JOIN conversations c2 ON c2.id = m.conversation_id
              WHERE c2.project_id = q.project_id
                AND ((c2.participant_a = q.pro_id AND c2.participant_b = p.owner_id)
                  OR (c2.participant_a = p.owner_id AND c2.participant_b = q.pro_id))) AS last_message_at
     FROM quotes q
     JOIN projects p ON p.id = q.project_id
     JOIN users u ON u.id = q.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = q.pro_id
     WHERE q.project_id = ? AND q.status != 'withdrawn'
     ORDER BY q.amount_cents ASC`,
  ).bind(projectId).all<QuoteWithPro>()
  return results ?? []
}

export async function listQuotesByPro(db: D1Database, proId: string): Promise<(QuoteRow & {
  project_title: string; project_category: string; project_status: string; project_address: string | null
  booking_id: string | null; booking_status: string | null; pro_marked_done_at: string | null
})[]> {
  const { results } = await db.prepare(
    `SELECT q.*, p.title AS project_title, p.category AS project_category,
            p.status AS project_status,
            CASE WHEN (q.status = 'sent' AND p.status IN ('open', 'quoted', 'booked'))
                   OR (q.status = 'accepted' AND (bk.id IS NULL OR bk.status != 'cancelled'))
                 THEN p.address ELSE NULL END AS project_address,
            bk.id AS booking_id, bk.status AS booking_status, bk.pro_marked_done_at AS pro_marked_done_at
     FROM quotes q JOIN projects p ON p.id = q.project_id
     -- p449 (audit C3/113): ONE booking row per quote -- the live one
     -- when there is one, else the newest -- never both after a
     -- cancel + re-accept created a second booking for the quote.
     LEFT JOIN bookings bk ON bk.id = (
       SELECT b2.id FROM bookings b2
       WHERE b2.source_type = 'quote' AND b2.source_id = q.id
       ORDER BY (b2.status = 'cancelled') ASC, b2.created_at DESC
       LIMIT 1
     )
     WHERE q.pro_id = ? ORDER BY q.created_at DESC LIMIT 200`,
  ).bind(proId).all<any>()
  return results ?? []
}

export async function setQuoteStatus(db: D1Database, id: string, status: string): Promise<void> {
  await db.prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?')
    .bind(status, nowIso(), id).run()
}

/** Decline only while the quote is still pending and the project belongs to this owner. */
export async function declineQuoteIfSent(db: D1Database, quoteId: string, ownerId: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE quotes SET status = 'declined', declined_kind = 'manual', updated_at = ?
     WHERE id = ? AND status = 'sent'
       AND project_id IN (SELECT id FROM projects WHERE owner_id = ?)`,
  ).bind(nowIso(), quoteId, ownerId).run()
  return Number(res.meta?.changes ?? 0) > 0
}

/** Withdraw only while the quote is still pending and belongs to this pro. */
export async function withdrawQuoteIfSent(db: D1Database, quoteId: string, proId: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE quotes SET status = 'withdrawn', updated_at = ?
     WHERE id = ? AND pro_id = ? AND status = 'sent'`,
  ).bind(nowIso(), quoteId, proId).run()
  return Number(res.meta?.changes ?? 0) > 0
}

/** Dec 17: withdrawing the last non-withdrawn quote puts the project
 *  back to open, so the owner never reads "Quotes received" over an
 *  empty list. One conditional update: a quote racing in either side
 *  of it wins -- its row blocks the flip, or createQuote flips an
 *  open project back to quoted. Declined rows keep it quoted. */
export async function reopenProjectIfOnlyWithdrawnQuotes(
  db: D1Database, projectId: string,
): Promise<void> {
  await db.prepare(
    `UPDATE projects SET status = 'open', updated_at = ?
     WHERE id = ? AND status = 'quoted'
       AND NOT EXISTS (
         SELECT 1 FROM quotes
         WHERE project_id = projects.id AND status != 'withdrawn'
       )`,
  ).bind(nowIso(), projectId).run()
}

// Atomic accept: quote→accepted, sibling quotes→declined, project→booked, create booking.
// All statements run in one D1 batch (transaction). The booking INSERT…SELECT is the mutex —
// if the project is no longer open/quoted, nothing is inserted and follow-up updates no-op.
export async function acceptQuoteTx(
  db: D1Database, quote: QuoteRow, homeownerId: string, scheduledAt?: string | null,
  opts: { today?: string; explicitUndated?: boolean } = {},
): Promise<string | null> {
  const bookingId = uuid()
  const offered = parseAvailableDates(quote.available_dates)
  const today = opts.today ?? zonedDateKeyOffset(0)
  let scheduled: string | null = null
  if (scheduledAt) {
    const wanted = String(scheduledAt)
    if (!offered.includes(wanted)) {
      throw new Error('scheduled_at_not_offered')
    }
    // p449 (audit C10/120): a past day can never be booked, even when
    // it is still sitting in the quote's offered list.
    if (wanted < today) {
      throw new Error('scheduled_at_past')
    }
    scheduled = wanted
  } else {
    // No date sent: the long-standing undated accept -- homeowner and
    // pro arrange the date later. (p449e: an explicitly sent past or
    // unoffered date is still rejected above; item 120.)
    scheduled = null
  }
  const now = nowIso()
  await db.batch([
    db.prepare(
      `INSERT INTO bookings (id, source_type, source_id, project_id, homeowner_id, pro_id, amount_cents, scheduled_at)
       SELECT ?, 'quote', ?, p.id, ?, ?, ?, ?
       FROM projects p
       WHERE p.id = ? AND p.status IN ('open', 'quoted')
         AND EXISTS (
           SELECT 1 FROM quotes q
           WHERE q.id = ? AND q.project_id = p.id AND q.status = 'sent'
         )`,
    ).bind(
      bookingId, quote.id, homeownerId, quote.pro_id, quote.amount_cents, scheduled,
      quote.project_id, quote.id,
    ),
    db.prepare(
      `UPDATE projects SET status = 'booked', updated_at = ?
       WHERE id = ? AND EXISTS (SELECT 1 FROM bookings WHERE id = ?)`,
    ).bind(now, quote.project_id, bookingId),
    db.prepare(
      `UPDATE quotes SET status = 'accepted', updated_at = ?
       WHERE id = ? AND status = 'sent' AND EXISTS (SELECT 1 FROM bookings WHERE id = ?)`,
    ).bind(now, quote.id, bookingId),
    db.prepare(
      `UPDATE quotes SET status = 'declined', declined_kind = 'auto', updated_at = ?
       WHERE project_id = ? AND id != ? AND status = 'sent'
         AND EXISTS (SELECT 1 FROM bookings WHERE id = ?)`,
    ).bind(now, quote.project_id, quote.id, bookingId),
  ])
  const created = await getBookingById(db, bookingId)
  return created ? bookingId : null
}

function parseAvailableDates(jsonArr: string): string[] {
  try {
    const a = JSON.parse(jsonArr)
    return Array.isArray(a) ? a.map((x) => String(x)).filter(Boolean) : []
  } catch {
    return []
  }
}

// ── Quick Jobs (module 5) ─────────────────────────────────────────────────────

export async function createQuickJob(
  db: D1Database,
  data: { owner_id: string; category: string; description: string; photo_keys: string[]; preferred_date?: string | null; address?: string | null; lat?: number | null; lng?: number | null },
): Promise<QuickJobRow> {
  const id = uuid()
  await db.prepare(
    `INSERT INTO quick_jobs (id, owner_id, category, description, photo_keys, preferred_date, address, lat, lng)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, data.owner_id, data.category, data.description, JSON.stringify(data.photo_keys),
    data.preferred_date ?? null, data.address ?? null, data.lat ?? null, data.lng ?? null).run()
  const row = await getQuickJobById(db, id)
  if (!row) throw new Error('createQuickJob: not found after insert')
  return row
}

export async function getQuickJobById(db: D1Database, id: string): Promise<QuickJobRow | null> {
  return db.prepare('SELECT * FROM quick_jobs WHERE id = ?').bind(id).first<QuickJobRow>()
}

// Hard-delete a Quick Job and its bids only while it is still open. Awarding a bid
// between the route's read and this write must leave the job and its booking in place.
export async function deleteQuickJobCascade(db: D1Database, jobId: string, ownerId: string): Promise<boolean> {
  const res = await db.batch([
    db.prepare(
      `DELETE FROM quick_job_bids WHERE quick_job_id = ?
       AND EXISTS (
         SELECT 1 FROM quick_jobs WHERE id = ? AND owner_id = ? AND status = 'open'
       )`,
    ).bind(jobId, jobId, ownerId),
    db.prepare(
      `DELETE FROM quick_jobs WHERE id = ? AND owner_id = ? AND status = 'open'`,
    ).bind(jobId, ownerId),
  ])
  return Number(res[1]?.meta?.changes ?? 0) > 0
}

export async function listOpenQuickJobs(
  db: D1Database, bbox?: { minLat: number; maxLat: number; minLng: number; maxLng: number }, category?: string,
): Promise<QuickJobRow[]> {
  const where: string[] = ["status = 'open'"]
  const args: unknown[] = []
  if (category) { where.push('category = ?'); args.push(category) }
  if (bbox) {
    // Include jobs within the box OR jobs with no coordinates (address wasn't
    // geocodable) so they're never hidden from the feed.
    where.push('(lat IS NULL OR lng IS NULL OR (lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?))')
    args.push(bbox.minLat, bbox.maxLat, bbox.minLng, bbox.maxLng)
  }
  const { results } = await db.prepare(
    `SELECT * FROM quick_jobs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`,
  ).bind(...args).all<QuickJobRow>()
  return results ?? []
}

// Active pros that have coordinates on file, for service-area matching (e.g. re-alerting
// pros when a Quick Job reopens). Returns each pro's service radius; the Haversine distance
// check is refined by the caller against the job location.
export async function listActiveProsWithLocation(
  db: D1Database, excludeProId?: string,
): Promise<{ pro_id: string; lat: number; lng: number; radius_mi: number; categories: string }[]> {
  const { results } = await db.prepare(
    `SELECT u.id AS pro_id, u.lat AS lat, u.lng AS lng,
            COALESCE(pp.service_radius_mi, 25) AS radius_mi,
            COALESCE(pp.categories, '[]') AS categories
     FROM users u LEFT JOIN pro_profiles pp ON pp.user_id = u.id
     WHERE u.role = 'pro' AND u.status = 'active' AND u.deleted_at IS NULL
       AND u.lat IS NOT NULL AND u.lng IS NOT NULL AND u.id != ?
     LIMIT 400`,
  ).bind(excludeProId ?? '').all<{ pro_id: string; lat: number; lng: number; radius_mi: number; categories: string }>()
  return results ?? []
}

// Cancelling a Quick Job booking re-opens the job for bidding: the cancelling pro's
// bid is declined, the other (auto-declined) bids are reactivated, and the job goes
// back to 'open'. Returns the pro ids to notify that it's open again.
export async function reopenQuickJobAfterCancel(
  db: D1Database, quickJobId: string, awardedProId: string, proCancelled: boolean,
): Promise<string[]> {
  const now = nowIso()
  // The awarded pro only stays locked out when THEY cancelled. If the property owner
  // cancelled, the pro did nothing wrong — their bid goes back on the board too
  // (the unique bid-per-pro index means they couldn't rebid otherwise).
  await db.batch([
    db.prepare("UPDATE quick_jobs SET status='open', updated_at=? WHERE id=?").bind(now, quickJobId),
    proCancelled
      ? db.prepare("UPDATE quick_job_bids SET status='declined' WHERE quick_job_id=? AND pro_id=?").bind(quickJobId, awardedProId)
      : db.prepare("UPDATE quick_job_bids SET status='sent' WHERE quick_job_id=? AND pro_id=? AND status IN ('accepted','declined')").bind(quickJobId, awardedProId),
    db.prepare("UPDATE quick_job_bids SET status='sent' WHERE quick_job_id=? AND pro_id != ? AND status='declined'").bind(quickJobId, awardedProId),
  ])
  const excludeArg = proCancelled ? awardedProId : '__none__'
  const { results } = await db.prepare(
    "SELECT DISTINCT pro_id FROM quick_job_bids WHERE quick_job_id=? AND pro_id != ? AND status='sent'",
  ).bind(quickJobId, excludeArg).all<{ pro_id: string }>()
  return (results ?? []).map((r) => r.pro_id)
}

/** Booking on a quote cancelled → reopen the project for quoting. The accepted quote is
 *  declined if the pro backed out, or reset to 'sent' if the property owner cancelled; other
 *  auto-declined quotes go back to 'sent' so the owner can pick again. */
export async function reopenProjectAfterCancel(
  db: D1Database, projectId: string, acceptedQuoteId: string, proCancelled: boolean,
): Promise<string[]> {
  const now = nowIso()
  // p449 (audit C3/113): only quotes the ACCEPT batch auto-declined come
  // back. A quote the homeowner declined by hand (declined_kind='manual')
  // stays declined -- cancelling a booking is not an undo of that call.
  // Legacy rows with no kind were declined before provenance existed;
  // the accept batch was the only bulk decliner, so they revive too,
  // EXCEPT rows already declined before this booking was accepted --
  // those carry an updated_at older than the accepted quote's, which
  // the auto batch can never produce.
  await db.batch([
    db.prepare("UPDATE projects SET status='quoted', updated_at=? WHERE id=? AND status='booked'").bind(now, projectId),
    proCancelled
      ? db.prepare("UPDATE quotes SET status='declined', declined_kind='manual', updated_at=? WHERE id=?").bind(now, acceptedQuoteId)
      : db.prepare("UPDATE quotes SET status='sent', declined_kind=NULL, updated_at=? WHERE id=? AND status='accepted'").bind(now, acceptedQuoteId),
    db.prepare(
      `UPDATE quotes SET status='sent', declined_kind=NULL, updated_at=?
       WHERE project_id=? AND id != ? AND status='declined'
         AND (declined_kind = 'auto'
              OR (declined_kind IS NULL AND updated_at >= (
                SELECT updated_at FROM quotes WHERE id = ?
              )))`,
    ).bind(now, projectId, acceptedQuoteId, acceptedQuoteId),
  ])
  // p449: revived quotes lose their past days -- a stale date must not
  // become bookable again just because the project reopened.
  const today = zonedDateKeyOffset(0)
  const { results: revived } = await db.prepare(
    "SELECT id, pro_id, available_dates FROM quotes WHERE project_id = ? AND status = 'sent'",
  ).bind(projectId).all<{ id: string; pro_id: string; available_dates: string }>()
  const revivedProIds: string[] = []
  for (const q of revived ?? []) {
    revivedProIds.push(q.pro_id)
    const kept = parseAvailableDates(q.available_dates).filter((d) => d >= today)
    if (kept.length !== parseAvailableDates(q.available_dates).length) {
      await db.prepare('UPDATE quotes SET available_dates = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(kept), now, q.id).run()
    }
  }
  return [...new Set(revivedProIds)]
}

export async function updateQuickJob(
  db: D1Database, id: string, ownerId: string,
  fields: { description?: string; address?: string | null; lat?: number | null; lng?: number | null },
): Promise<boolean> {
  const allowed = ['description', 'address', 'lat', 'lng']
  const sets: string[] = []; const args: unknown[] = []
  for (const k of allowed) {
    if ((fields as any)[k] === undefined) continue
    sets.push(`${k} = ?`); args.push((fields as any)[k])
  }
  if (!sets.length) return true
  sets.push('updated_at = ?'); args.push(nowIso(), id, ownerId)
  const res = await db.prepare(
    `UPDATE quick_jobs SET ${sets.join(', ')}
     WHERE id = ? AND owner_id = ? AND status = 'open'`,
  ).bind(...args).run()
  return Number(res.meta?.changes ?? 0) > 0
}

export async function listQuickJobsByOwner(db: D1Database, ownerId: string): Promise<QuickJobRow[]> {
  const { results } = await db.prepare(
    'SELECT * FROM quick_jobs WHERE owner_id = ? ORDER BY created_at DESC LIMIT 200',
  ).bind(ownerId).all<QuickJobRow>()
  return results ?? []
}

export async function createBid(
  db: D1Database,
  data: { quick_job_id: string; pro_id: string; amount_cents: number; note?: string; availability?: string },
): Promise<BidRow> {
  const id = uuid()
  await db.prepare(
    `INSERT INTO quick_job_bids (id, quick_job_id, pro_id, amount_cents, note, availability)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(id, data.quick_job_id, data.pro_id, data.amount_cents, data.note ?? null, data.availability ?? null).run()
  const row = await getBidById(db, id)
  if (!row) throw new Error('createBid: not found after insert')
  return row
}

export async function getBidById(db: D1Database, id: string): Promise<BidRow | null> {
  return db.prepare('SELECT * FROM quick_job_bids WHERE id = ?').bind(id).first<BidRow>()
}

export async function listBidsForQuickJob(db: D1Database, jobId: string): Promise<BidRow[]> {
  const { results } = await db.prepare('SELECT * FROM quick_job_bids WHERE quick_job_id = ? ORDER BY created_at DESC')
    .bind(jobId).all<BidRow>()
  return results ?? []
}

export async function listBidsByPro(db: D1Database, proId: string): Promise<BidRow[]> {
  const { results } = await db.prepare(
    'SELECT * FROM quick_job_bids WHERE pro_id = ? ORDER BY created_at DESC LIMIT 200',
  ).bind(proId).all<BidRow>()
  return results ?? []
}

// Atomic award: bid→accepted, sibling bids→declined, job→awarded, create booking.
// Single D1 batch (transaction); INSERT…SELECT is the mutex (see acceptQuoteTx).
export async function awardBidTx(db: D1Database, bid: BidRow, job: QuickJobRow): Promise<string | null> {
  const bookingId = uuid()
  const now = nowIso()
  await db.batch([
    db.prepare(
      `INSERT INTO bookings (id, source_type, source_id, quick_job_id, homeowner_id, pro_id, amount_cents, scheduled_at)
       SELECT ?, 'quick_job', ?, qj.id, ?, ?, ?, ?
       FROM quick_jobs qj
       WHERE qj.id = ? AND qj.status = 'open'`,
    ).bind(
      bookingId, bid.id, job.owner_id, bid.pro_id, bid.amount_cents, job.preferred_date,
      bid.quick_job_id,
    ),
    db.prepare(
      `UPDATE quick_jobs SET status = 'awarded', updated_at = ?
       WHERE id = ? AND EXISTS (SELECT 1 FROM bookings WHERE id = ?)`,
    ).bind(now, bid.quick_job_id, bookingId),
    db.prepare(
      `UPDATE quick_job_bids SET status = 'accepted'
       WHERE id = ? AND EXISTS (SELECT 1 FROM bookings WHERE id = ?)`,
    ).bind(bid.id, bookingId),
    db.prepare(
      `UPDATE quick_job_bids SET status = 'declined'
       WHERE quick_job_id = ? AND id != ? AND status = 'sent'
         AND EXISTS (SELECT 1 FROM bookings WHERE id = ?)`,
    ).bind(bid.quick_job_id, bid.id, bookingId),
  ])
  const created = await getBookingById(db, bookingId)
  return created ? bookingId : null
}

// ── Bookings & availability (module 6) ────────────────────────────────────────

export async function getBookingById(db: D1Database, id: string): Promise<BookingRow | null> {
  return db.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first<BookingRow>()
}

export async function listBookingsForUser(
  db: D1Database, userId: string, role: Role,
): Promise<(BookingRow & { title: string; category: string | null; address: string | null; homeowner_name: string; homeowner_avatar_key: string | null; pro_name: string })[]> {
  // #15: this unpaged default used to stop at the first 200 rows in
  // schedule order, so past 200 bookings a finished job, a booking, or a
  // review silently fell off Records, project pages, and won-Lead
  // recovery. Walk the keyset pages (same order, same row shape) until
  // the account's list is complete; the high cap only guards against a
  // runaway cursor.
  type Row = BookingRow & { title: string; category: string | null; address: string | null; homeowner_name: string; homeowner_avatar_key: string | null; pro_name: string }
  const rows: Row[] = []
  let next: string | null = null
  do {
    const cursor = next ? decodeBookingCursor(next) : null
    if (next && !cursor) break
    const page = await listBookingsPage(db, userId, role, 200, cursor)
    rows.push(...page.rows)
    next = page.next
  } while (next && rows.length < 10000)
  return rows.slice(0, 10000)
}

export async function updateBooking(
  db: D1Database, id: string,
  fields: Partial<Pick<BookingRow, 'scheduled_at' | 'status' | 'pro_marked_done_at' | 'completed_at' | 'cancel_reason' | 'reminder_day_before_at' | 'reminder_day_of_at'>>,
): Promise<void> {
  const sets: string[] = []
  const args: unknown[] = []
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    sets.push(`${k} = ?`); args.push(v)
  }
  if (!sets.length) return
  sets.push('updated_at = ?'); args.push(nowIso(), id)
  await db.prepare(`UPDATE bookings SET ${sets.join(', ')} WHERE id = ?`).bind(...args).run()
}

const BOOKING_LIST_SELECT = `SELECT b.*,
            COALESCE(p.title, NULLIF(ji.description, ''), 'Quick Job') AS title,
            COALESCE(p.title, NULLIF(ji.description, ''), 'Quick Job') AS project_title,
            COALESCE(p.category, qj.category, CASE WHEN ji.id IS NOT NULL THEN 'Junk removal' END) AS category,
            COALESCE(p.address, qj.address, ji.address) AS address,
            COALESCE(p.description, qj.description, ji.description) AS notes,
            hu.full_name AS homeowner_name,
            hu.avatar_key AS homeowner_avatar_key,
            COALESCE(NULLIF(pp.business_name, ''), pu.full_name) AS pro_name
     FROM bookings b
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     LEFT JOIN junk_it_requests ji ON ji.id = b.junk_it_id
     JOIN users hu ON hu.id = b.homeowner_id
     JOIN users pu ON pu.id = b.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = b.pro_id`

/**
 * One keyset page. `limit` is the caller's page size (already bounded).
 * A continuation cursor is returned only when another row remains.
 */
export async function listBookingsPage(
  db: D1Database, userId: string, role: Role, limit: number, cursor: BookingCursor | null,
): Promise<{ rows: Awaited<ReturnType<typeof listBookingsForUser>>; next: string | null }> {
  const col = role === 'pro' ? 'pro_id' : 'homeowner_id'
  const has = cursor ? 1 : 0
  const n = cursor?.n ?? 0
  const s = cursor?.s ?? ''
  const c = cursor?.c ?? ''
  const i = cursor?.i ?? ''
  const { results } = await db.prepare(
    `${BOOKING_LIST_SELECT}
     WHERE b.${col} = ?
       AND (
         ? = 0
         OR (b.scheduled_at IS NULL) > ?
         OR ((b.scheduled_at IS NULL) = ? AND ? = 0 AND b.scheduled_at > ?)
         OR (
           (b.scheduled_at IS NULL) = ?
           AND (? = 1 OR b.scheduled_at = ?)
           AND b.created_at < ?
         )
         OR (
           (b.scheduled_at IS NULL) = ?
           AND (? = 1 OR b.scheduled_at = ?)
           AND b.created_at = ?
           AND b.id > ?
         )
       )
     ORDER BY (b.scheduled_at IS NULL), b.scheduled_at ASC, b.created_at DESC, b.id ASC
     LIMIT ?`,
  ).bind(
    userId,
    has,
    n,
    n, n, s,
    n, n, s, c,
    n, n, s, c, i,
    limit + 1,
  ).all<any>()
  const all = results ?? []
  const rows = all.slice(0, limit)
  if (all.length <= limit) return { rows, next: null }
  const next = bookingCursorFromRow(rows[rows.length - 1])
  if (!next) throw new Error('booking page cursor')
  return { rows, next: encodeBookingCursor(next) }
}

/**
 * Calendar date key (YYYY-MM-DD) in a product timezone.
 * Job reminders use America/New_York so US evening jobs are not shifted by UTC midnight.
 */
export function zonedDateKeyOffset(dayOffset: number, timeZone = 'America/New_York'): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date())
  const y = Number(parts.find((p) => p.type === 'year')?.value)
  const m = Number(parts.find((p) => p.type === 'month')?.value)
  const d = Number(parts.find((p) => p.type === 'day')?.value)
  // Civil-date arithmetic (not wall-clock +24h) avoids DST edge errors.
  return new Date(Date.UTC(y, m - 1, d + dayOffset)).toISOString().slice(0, 10)
}

/** Bookings needing a day-before or day-of reminder (confirmed/in_progress, scheduled, not yet reminded). */
export function bookingCivilDay(scheduledAt: string): string {
  // p449 (audit C16/126): a date-only value IS its civil day. A timestamp
  // is read in America/New_York (the product timezone the rest of the
  // reminder system already uses) -- never by its UTC date, which put
  // an 8pm Eastern job's reminder on the wrong day.
  if (!scheduledAt.includes('T')) return scheduledAt.slice(0, 10)
  const ms = Date.parse(scheduledAt)
  if (!Number.isFinite(ms)) return scheduledAt.slice(0, 10)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms))
  const y = parts.find((x) => x.type === 'year')?.value ?? ''
  const m = parts.find((x) => x.type === 'month')?.value ?? ''
  const d = parts.find((x) => x.type === 'day')?.value ?? ''
  return y && m && d ? y + '-' + m + '-' + d : scheduledAt.slice(0, 10)
}

export async function listBookingsForJobReminder(
  db: D1Database, kind: 'day_before' | 'day_of',
): Promise<(BookingRow & { title: string; category: string | null })[]> {
  const col = kind === 'day_before' ? 'reminder_day_before_at' : 'reminder_day_of_at'
  const targetDate = zonedDateKeyOffset(kind === 'day_before' ? 1 : 0)
  const { results } = await db.prepare(
    `SELECT b.*,
            COALESCE(p.title, 'Quick Job') AS title,
            COALESCE(p.category, qj.category) AS category
     FROM bookings b
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     WHERE b.status IN ('confirmed', 'in_progress')
       AND b.scheduled_at IS NOT NULL
       AND b.${col} IS NULL
     ORDER BY b.scheduled_at ASC
     LIMIT 500`,
  ).all<any>()
  return (results ?? []).filter((b: any) => bookingCivilDay(String(b.scheduled_at)) === targetDate).slice(0, 100)
}

/** #256: conditional claim — true only for the run that set the mark. */
export async function markBookingJobReminder(
  db: D1Database, id: string, kind: 'day_before' | 'day_of',
): Promise<boolean> {
  const col = kind === 'day_before' ? 'reminder_day_before_at' : 'reminder_day_of_at'
  const ts = nowIso()
  const r = await db.prepare(`UPDATE bookings SET ${col} = ?, updated_at = ? WHERE id = ? AND ${col} IS NULL`)
    .bind(ts, ts, id).run()
  return (r.meta?.changes ?? 0) === 1
}

/** p449 (audit C1/110, Gabriel's rule): ONLY bookings the pro already
 *  marked done can ever auto-close, and only after a warning. This list
 *  is the warning step: marked done at least 7 days ago, never warned. */
export async function listBookingsForAutoCloseWarning(
  db: D1Database, cutoffIso: string,
): Promise<BookingRow[]> {
  const { results } = await db.prepare(
    `SELECT *
     FROM bookings
     WHERE status IN ('confirmed', 'in_progress')
       AND pro_marked_done_at IS NOT NULL
       AND pro_marked_done_at <= ?
       AND auto_close_warned_at IS NULL
     ORDER BY pro_marked_done_at ASC
     LIMIT 100`,
  ).bind(cutoffIso).all<BookingRow>()
  return results ?? []
}

export async function markBookingAutoCloseWarned(db: D1Database, id: string): Promise<void> {
  const ts = nowIso()
  await db.prepare(
    'UPDATE bookings SET auto_close_warned_at = ?, updated_at = ? WHERE id = ? AND auto_close_warned_at IS NULL',
  ).bind(ts, ts, id).run()
}

/** p449: the close step -- marked done at least 14 days ago AND warned
 *  at least 24 hours ago. A booking nobody marked done is never here. */
export async function listBookingsForAutoClose(
  db: D1Database, markedCutoffIso: string, warnedCutoffIso: string,
): Promise<BookingRow[]> {
  const { results } = await db.prepare(
    `SELECT *
     FROM bookings
     WHERE status IN ('confirmed', 'in_progress')
       AND pro_marked_done_at IS NOT NULL
       AND pro_marked_done_at <= ?
       AND auto_close_warned_at IS NOT NULL
       AND auto_close_warned_at <= ?
     ORDER BY pro_marked_done_at ASC
     LIMIT 100`,
  ).bind(markedCutoffIso, warnedCutoffIso).all<BookingRow>()
  return results ?? []
}

export async function completeBookingAutomatically(db: D1Database, booking: BookingRow): Promise<boolean> {
  const ts = nowIso()
  const result = await db.prepare(
    `UPDATE bookings
     SET status = 'completed',
         completed_at = ?,
         updated_at = ?
     WHERE id = ?
       AND status IN ('confirmed', 'in_progress')
       AND pro_marked_done_at IS NOT NULL`,
  ).bind(ts, ts, booking.id).run()
  const changed = Number(result.meta?.changes ?? 0) > 0
  if (changed && booking.project_id) {
    await db.prepare(
      `UPDATE projects SET status = 'completed', updated_at = ?
       WHERE id = ? AND status NOT IN ('cancelled', 'closed')`,
    ).bind(ts, booking.project_id).run()
  }
  // p362: a Junk It booking auto-closing completes its request too, the
  // same agreement the manual booking completion already keeps. Only an
  // accepted request moves; anything else was already settled elsewhere.
  if (changed && booking.junk_it_id) {
    await db.prepare(
      `UPDATE junk_it_requests SET status = 'completed', completed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'accepted'`,
    ).bind(ts, ts, booking.junk_it_id).run()
  }
  return changed
}

export async function getProAvailability(db: D1Database, proId: string) {
  return db.prepare('SELECT slots FROM pro_availability WHERE pro_id = ?').bind(proId).first<{ slots: string }>()
}

export async function setProAvailability(db: D1Database, proId: string, slots: unknown): Promise<void> {
  await db.prepare(
    `INSERT INTO pro_availability (pro_id, slots, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(pro_id) DO UPDATE SET slots = excluded.slots, updated_at = excluded.updated_at`,
  ).bind(proId, JSON.stringify(slots), nowIso()).run()
}

// ── Media (module 16) ─────────────────────────────────────────────────────────

export async function recordMedia(
  db: D1Database, key: string, ownerId: string, mime: string, size: number, purpose: string,
): Promise<void> {
  await db.prepare(
    'INSERT INTO media (id, key, owner_id, mime, size, purpose) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(uuid(), key, ownerId, mime, size, purpose).run()
}

export async function getMediaByKey(db: D1Database, key: string) {
  return db.prepare('SELECT * FROM media WHERE key = ?').bind(key).first<{
    id: string; key: string; owner_id: string | null; mime: string | null; purpose: string | null
  }>()
}

/** p456 (audit 257): oldest unattached-upload candidates for the orphan
 *  sweep. 'verification' rows are excluded here so identity documents are
 *  never swept, whatever references exist. */
export async function listOrphanMediaCandidates(
  db: D1Database, cutoffIso: string, limit: number,
): Promise<{ key: string; purpose: string | null; created_at: string }[]> {
  const { results } = await db.prepare(
    `SELECT key, purpose, created_at FROM media
      WHERE created_at < ? AND (purpose IS NULL OR purpose <> 'verification')
      ORDER BY created_at ASC LIMIT ?`,
  ).bind(cutoffIso, limit).all<{ key: string; purpose: string | null; created_at: string }>()
  return results ?? []
}

export async function deleteMediaRowByKey(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM media WHERE key = ?').bind(key).run()
}

/** Ensure every media key exists, is owned by the caller, and (optionally) has an allowed purpose. */
export async function assertOwnedMediaKeys(
  db: D1Database,
  ownerId: string,
  keys: string[],
  allowedPurposes?: string[],
): Promise<string | null> {
  const unique = [...new Set(keys.map((k) => String(k).trim()).filter(Boolean))]
  for (const key of unique) {
    const m = await getMediaByKey(db, key)
    if (!m || m.owner_id !== ownerId) {
      return 'One or more files are invalid or not owned by you. Re-upload and try again.'
    }
    if (allowedPurposes?.length && m.purpose && !allowedPurposes.includes(m.purpose)) {
      return 'One or more files cannot be used here. Upload a new file for this purpose and try again.'
    }
  }
  return null
}

// ════════════════════════════════════════════════════════════════════════════
// Trust, profiles & directory (modules 7, 11, 12)
// ════════════════════════════════════════════════════════════════════════════

// ── Reviews (module 7, double-blind) ──────────────────────────────────────────

export interface ReviewRow {
  id: string; booking_id: string; author_id: string; target_id: string
  direction: 'hw_to_pro' | 'pro_to_hw'; rating: number; comment: string | null
  is_published: number; created_at: string; published_at: string | null
  rating_quality?: number | null; rating_communication?: number | null
  rating_timeliness?: number | null; rating_value?: number | null
  // Present on joined list queries.
  author_name?: string | null
  company_name?: string | null
  job_title?: string | null
  target_name?: string | null
}

export const REVIEW_CATEGORIES = ['quality', 'communication', 'timeliness', 'value'] as const
export type ReviewCategory = typeof REVIEW_CATEGORIES[number]

/** 1–5 integer or undefined. Anything else is dropped rather than clamped. */
export function parseCategoryScore(v: unknown): number | undefined {
  const n = Math.round(Number(v))
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : undefined
}

export async function getReviewForBookingDirection(
  db: D1Database, bookingId: string, direction: string,
): Promise<ReviewRow | null> {
  return db.prepare('SELECT * FROM reviews WHERE booking_id = ? AND direction = ?')
    .bind(bookingId, direction).first<ReviewRow>()
}

export async function createReview(
  db: D1Database,
  d: {
    booking_id: string; author_id: string; target_id: string; direction: string
    rating: number; comment?: string
    quality?: number; communication?: number; timeliness?: number; value?: number
  },
): Promise<string> {
  const id = uuid()
  await db.prepare(
    `INSERT INTO reviews (id, booking_id, author_id, target_id, direction, rating, comment,
                          rating_quality, rating_communication, rating_timeliness, rating_value)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, d.booking_id, d.author_id, d.target_id, d.direction, d.rating, d.comment ?? null,
    d.quality ?? null, d.communication ?? null, d.timeliness ?? null, d.value ?? null,
  ).run()
  return id
}

// Publish both reviews on a booking (called when both submitted or after the 7-day window).
export async function publishBookingReviews(db: D1Database, bookingId: string): Promise<void> {
  await db.prepare('UPDATE reviews SET is_published = 1, published_at = ? WHERE booking_id = ? AND is_published = 0')
    .bind(nowIso(), bookingId).run()
}

// Recompute a pro's aggregate rating from published hw_to_pro reviews.
export async function recomputeProRating(db: D1Database, proId: string): Promise<void> {
  const row = await db.prepare(
    "SELECT AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE target_id = ? AND direction = 'hw_to_pro' AND is_published = 1",
  ).bind(proId).first<{ avg: number | null; n: number }>()
  await db.prepare('UPDATE pro_profiles SET avg_rating = ?, rating_count = ?, updated_at = ? WHERE user_id = ?')
    .bind(row?.avg ?? 0, row?.n ?? 0, nowIso(), proId).run()
}

// Published reviews for a pro, joined to the reviewer and the job they came from so the public
// profile can show who wrote it and what it was for.
export async function listPublishedReviewsForPro(
  db: D1Database, proId: string, opts: { limit?: number; offset?: number } = {},
): Promise<ReviewRow[]> {
  // #99: the list used to hard-cap at the latest 100 with no way to
  // page further, so a busy Pro's older reviews were unreachable and
  // any client counting from the list got the wrong totals. Callers
  // may page (bounded); the profile payload's avg_rating/rating_count
  // aggregates stay the totals of record.
  const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)))
  const offset = Math.max(0, Math.floor(opts.offset ?? 0))
  const { results } = await db.prepare(
    `SELECT r.*,
            au.full_name AS author_name,
            COALESCE(NULLIF(p.title, ''), NULLIF(qj.description, '')) AS job_title
     FROM reviews r
     LEFT JOIN users au ON au.id = r.author_id
     LEFT JOIN bookings b ON b.id = r.booking_id
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     WHERE r.target_id = ? AND r.direction = 'hw_to_pro' AND r.is_published = 1
     ORDER BY r.published_at DESC LIMIT ? OFFSET ?`,
  ).bind(proId, limit, offset).all<ReviewRow>()
  return results ?? []
}

export async function countPublishedReviewsForPro(db: D1Database, proId: string): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM reviews
     WHERE target_id = ? AND direction = 'hw_to_pro' AND is_published = 1`,
  ).bind(proId).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

/** Completed bookings for a pro — the only defensible "jobs completed" number we have. */
export async function countCompletedJobsForPro(db: D1Database, proId: string): Promise<number> {
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM bookings WHERE pro_id = ? AND status = 'completed'",
  ).bind(proId).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

/** Closed Buy & Sell deals for a realtor (p243) — a live COUNT only, the
 *  mirror of the Pro jobs-done number. Active/cancelled never count, and
 *  no client, address, or amount ever leaves this query. */
export async function countClosedDealsForRealtor(db: D1Database, realtorId: string): Promise<number> {
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM transactions WHERE realtor_id = ? AND status = 'closed'",
  ).bind(realtorId).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

export interface ProResponseStats {
  /** Share of inbound threads the pro ever replied to, 0–1. */
  rate: number
  /** Median minutes to first reply, over threads that got one. */
  median_minutes: number | null
  /** Threads the average is drawn from — callers hide the stat on thin samples. */
  sample: number
}

// Median time from "someone messaged this pro" to "the pro replied", derived from the messages
// table. Returns null below a 3-thread sample: one fast reply is not a response time.
export async function getProResponseStats(db: D1Database, proId: string): Promise<ProResponseStats | null> {
  const { results } = await db.prepare(
    `WITH conv AS (
       SELECT id FROM conversations WHERE participant_a = ?1 OR participant_b = ?1
     ),
     first_in AS (
       SELECT m.conversation_id AS cid, MIN(m.created_at) AS in_at
       FROM messages m
       WHERE m.conversation_id IN (SELECT id FROM conv) AND m.sender_id <> ?1
       GROUP BY m.conversation_id
     )
     SELECT f.in_at AS in_at,
            (SELECT MIN(m2.created_at) FROM messages m2
              WHERE m2.conversation_id = f.cid AND m2.sender_id = ?1 AND m2.created_at > f.in_at) AS out_at
     FROM first_in f
     ORDER BY f.in_at DESC
     LIMIT 50`,
  ).bind(proId).all<{ in_at: string; out_at: string | null }>()

  const rows = results ?? []
  if (rows.length < 3) return null

  const deltas: number[] = []
  let replied = 0
  for (const r of rows) {
    if (!r.out_at) continue
    replied++
    const ms = new Date(r.out_at).getTime() - new Date(r.in_at).getTime()
    if (Number.isFinite(ms) && ms >= 0) deltas.push(ms / 60000)
  }

  deltas.sort((a, b) => a - b)
  const median = deltas.length
    ? (deltas.length % 2
      ? deltas[(deltas.length - 1) / 2]
      : (deltas[deltas.length / 2 - 1] + deltas[deltas.length / 2]) / 2)
    : null

  return {
    rate: replied / rows.length,
    median_minutes: median === null ? null : Math.round(median),
    sample: rows.length,
  }
}

// Per-category averages over reviews that actually carry a score for that category.
export async function getProCategoryRatings(
  db: D1Database, proId: string,
): Promise<Record<ReviewCategory, { avg: number; count: number }>> {
  const row = await db.prepare(
    `SELECT AVG(rating_quality) AS q_avg, COUNT(rating_quality) AS q_n,
            AVG(rating_communication) AS c_avg, COUNT(rating_communication) AS c_n,
            AVG(rating_timeliness) AS t_avg, COUNT(rating_timeliness) AS t_n,
            AVG(rating_value) AS v_avg, COUNT(rating_value) AS v_n
     FROM reviews
     WHERE target_id = ? AND direction = 'hw_to_pro' AND is_published = 1`,
  ).bind(proId).first<any>()
  const pick = (avg: any, n: any) => ({
    avg: Math.round((Number(avg) || 0) * 10) / 10,
    count: Number(n) || 0,
  })
  return {
    quality: pick(row?.q_avg, row?.q_n),
    communication: pick(row?.c_avg, row?.c_n),
    timeliness: pick(row?.t_avg, row?.t_n),
    value: pick(row?.v_avg, row?.v_n),
  }
}

// Published reviews a property owner (project owner) received from pros — their "as a customer"
// reputation. Lets a pro size up a property owner before quoting/bidding.
export async function listPublishedReviewsForHomeowner(db: D1Database, homeownerId: string): Promise<ReviewRow[]> {
  const { results } = await db.prepare(
    `SELECT r.*,
            au.full_name AS author_name,
            COALESCE(NULLIF(pp.business_name, ''), au.full_name, 'Company') AS company_name,
            COALESCE(NULLIF(p.title, ''), NULLIF(qj.description, '')) AS job_title
     FROM reviews r
     LEFT JOIN users au ON au.id = r.author_id
     LEFT JOIN pro_profiles pp ON pp.user_id = r.author_id
     LEFT JOIN bookings b ON b.id = r.booking_id
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     WHERE r.target_id = ? AND r.direction = 'pro_to_hw' AND r.is_published = 1
     ORDER BY r.published_at DESC LIMIT 100`,
  ).bind(homeownerId).all<ReviewRow>()
  return results ?? []
}

/**
 * #75: who may open a homeowner's received reviews directly — the
 * homeowner themselves, an admin, or a Pro with a real work link to
 * them: booked them, quoted one of their projects, ran one of their
 * quick jobs, has a conversation with them, or authored one of the
 * reviews. Everyone else signed in gets a closed door.
 */
export async function canViewHomeownerReviews(db: D1Database, viewerId: string, homeownerId: string): Promise<boolean> {
  if (viewerId === homeownerId) return true
  const row = await db.prepare(
    `SELECT
       (SELECT role FROM users WHERE id = ?) AS role,
       EXISTS (SELECT 1 FROM bookings WHERE pro_id = ? AND homeowner_id = ?) AS b,
       EXISTS (SELECT 1 FROM quotes q JOIN projects p ON p.id = q.project_id WHERE q.pro_id = ? AND p.owner_id = ?) AS q,
       EXISTS (SELECT 1 FROM quick_job_bids qb JOIN quick_jobs qj2 ON qj2.id = qb.quick_job_id WHERE qb.pro_id = ? AND qj2.owner_id = ?) AS qj,
       EXISTS (SELECT 1 FROM conversations WHERE (participant_a = ? AND participant_b = ?) OR (participant_a = ? AND participant_b = ?)) AS cv,
       EXISTS (SELECT 1 FROM reviews WHERE target_id = ? AND author_id = ?) AS rv`,
  ).bind(
    viewerId,
    viewerId, homeownerId,
    viewerId, homeownerId,
    viewerId, homeownerId,
    viewerId, homeownerId, homeownerId, viewerId,
    homeownerId, viewerId,
  ).first<any>()
  if (!row) return false
  if (row.role === 'admin') return true
  return !!(Number(row.b) || Number(row.q) || Number(row.qj) || Number(row.cv) || Number(row.rv))
}

/** Batch owner display cards for the pro leads feed (name + customer rating). */
export async function ownerLeadCardsByIds(
  db: D1Database, ids: string[],
): Promise<Map<string, { owner_name: string; owner_rating: number; owner_review_count: number }>> {
  const out = new Map<string, { owner_name: string; owner_rating: number; owner_review_count: number }>()
  if (!ids.length) return out
  const chunk = 80
  const slices: string[][] = []
  for (let i = 0; i < ids.length; i += chunk) slices.push(ids.slice(i, i + chunk))
  const chunkRows = await Promise.all(slices.map(async (slice) => {
    const ph = slice.map(() => '?').join(',')
    const { results } = await db.prepare(
      `SELECT u.id, u.full_name,
              (SELECT AVG(r.rating) FROM reviews r
                WHERE r.target_id = u.id AND r.direction = 'pro_to_hw' AND r.is_published = 1) AS avg_rating,
              (SELECT COUNT(*) FROM reviews r
                WHERE r.target_id = u.id AND r.direction = 'pro_to_hw' AND r.is_published = 1) AS review_count
       FROM users u WHERE u.id IN (${ph})`,
    ).bind(...slice).all<{ id: string; full_name: string | null; avg_rating: number | null; review_count: number | null }>()
    return results ?? []
  }))
  for (const results of chunkRows) {
    for (const r of results) {
      const n = Number(r.review_count) || 0
      const avg = n > 0 ? Math.round((Number(r.avg_rating) || 0) * 100) / 100 : 0
      out.set(r.id, {
        owner_name: String(r.full_name || '').trim() || 'Homeowner',
        owner_rating: avg,
        owner_review_count: n,
      })
    }
  }
  return out
}

// Bookings awaiting the caller's review (completed, no review yet from this author).
// Pros skip realtor-managed jobs (pro→hw reviews are blocked for those).
export async function listPendingReviewBookings(db: D1Database, userId: string): Promise<any[]> {
  const { results } = await db.prepare(
    `SELECT b.*,
            COALESCE(p.title, qj.description, ji.description, 'Completed job') AS title,
            COALESCE(p.title, qj.description, ji.description, 'Completed job') AS project_title,
            COALESCE(NULLIF(pp.business_name, ''), pu.full_name, 'Pro') AS pro_name,
            COALESCE(NULLIF(pp.business_name, ''), pu.full_name, 'Pro') AS business_name,
            hu.full_name AS homeowner_name
     FROM bookings b
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     LEFT JOIN junk_it_requests ji ON ji.id = b.junk_it_id
     LEFT JOIN users pu ON pu.id = b.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = b.pro_id
     LEFT JOIN users hu ON hu.id = b.homeowner_id
     WHERE b.status = 'completed' AND (b.homeowner_id = ? OR b.pro_id = ?)
       AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.booking_id = b.id AND r.author_id = ?)
       AND NOT (
         b.pro_id = ?
         AND hu.role = 'realtor'
       )
     ORDER BY b.completed_at DESC`,
  ).bind(userId, userId, userId, userId).all<any>()
  return results ?? []
}

// Private property owner trust score (avg of published pro_to_hw reviews about them).
export async function getTrustScore(db: D1Database, homeownerId: string): Promise<{ avg: number; n: number }> {
  const row = await db.prepare(
    "SELECT AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE target_id = ? AND direction = 'pro_to_hw' AND is_published = 1",
  ).bind(homeownerId).first<{ avg: number | null; n: number }>()
  return { avg: row?.avg ?? 0, n: row?.n ?? 0 }
}

// Cron: bookings completed ≥7 days ago that still have unpublished reviews → publish + recompute.
// Returns the reviews that just became visible so the caller can notify each
// recipient. Publishing IS the mark: a released review is never selected
// again, so a failed notice skips that one message instead of double-sending
// on the next run (same discipline as the deadline reminders).
/** #256: bookings released per hourly run, oldest first review first. */
export const REVIEW_RELEASE_LIMIT = 200

export async function releaseDueReviews(db: D1Database): Promise<Array<{
  id: string; booking_id: string; pro_id: string; target_id: string; author_id: string;
  rating: number; author_name: string | null
}>> {
  type Released = {
    id: string; booking_id: string; pro_id: string; target_id: string; author_id: string;
    rating: number; author_name: string | null
  }
  const cutoff = new Date(Date.now() - 7 * 86_400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
  // p449 (audit C33/144): the blind window runs from the FIRST review's
  // own writing time, not the completion date. A first review written
  // 8+ days after completion used to publish at once (completion + 7d
  // had already passed) and the other side could read it before writing
  // theirs. Now every first review stays blind until both sides wrote
  // or 7 days passed since IT was written.
  //
  // #256: bounded (REVIEW_RELEASE_LIMIT bookings, oldest first), and the
  // publish is the claim — a booking is returned (and so notified) only
  // by the run whose UPDATE actually flipped its reviews. An overlapping
  // run that read the same booking publishes nothing and returns nothing.
  const { results: dueRows } = await db.prepare(
    `SELECT r.booking_id, MIN(r.created_at) AS first_at
     FROM reviews r JOIN bookings b ON b.id = r.booking_id
     WHERE r.is_published = 0 AND b.completed_at IS NOT NULL
       AND r.created_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM reviews r2
         WHERE r2.booking_id = r.booking_id AND r2.created_at > ?
       )
     GROUP BY r.booking_id
     ORDER BY first_at ASC
     LIMIT ?`,
  ).bind(cutoff, cutoff, REVIEW_RELEASE_LIMIT).all<{ booking_id: string }>()
  const released: Released[] = []
  const seen = new Set<string>()
  for (const due of dueRows ?? []) {
    if (seen.has(due.booking_id)) continue
    seen.add(due.booking_id)
    const ts = nowIso()
    const res = await db.prepare(
      'UPDATE reviews SET is_published = 1, published_at = ? WHERE booking_id = ? AND is_published = 0',
    ).bind(ts, due.booking_id).run()
    if ((res.meta?.changes ?? 0) === 0) continue // another run published it
    const { results } = await db.prepare(
      `SELECT r.id, r.booking_id, b.pro_id, r.target_id, r.author_id, r.rating,
              au.full_name AS author_name
       FROM reviews r JOIN bookings b ON b.id = r.booking_id
       LEFT JOIN users au ON au.id = r.author_id
       WHERE r.booking_id = ? AND r.is_published = 1 AND r.published_at = ?
       ORDER BY r.created_at ASC`,
    ).bind(due.booking_id, ts).all<Released>()
    const rows = (results ?? []).filter((r) => r.booking_id === due.booking_id)
    released.push(...rows)
    if (rows[0]) await recomputeProRating(db, rows[0].pro_id)
  }
  return released
}

// ── Pro profile + directory (module 11) ───────────────────────────────────────

export async function getProProfile(db: D1Database, userId: string) {
  return db.prepare(
    `SELECT pp.*, u.full_name, u.email, u.phone, u.address, u.lat, u.lng
     FROM pro_profiles pp JOIN users u ON u.id = pp.user_id WHERE pp.user_id = ?`,
  ).bind(userId).first<any>()
}

// #78: profile text fields get the same bounded treatment as the
// rest of the API — generous caps, sliced at this one write door so
// every caller (app, site, admin) is bounded identically.
const PRO_PROFILE_STRING_CAPS: Record<string, number> = {
  business_name: 200, service_area_zip: 10, bio: 2000, license_no: 100,
  logo_key: 300, banner_key: 300, contact: 500, visibility: 10,
}
const REALTOR_PROFILE_STRING_CAPS: Record<string, number> = {
  headline: 200, bio: 2000, brokerage: 200, photo_key: 300, banner_key: 300,
  contact: 500, website: 500, public_email: 200, public_phone: 50, visibility: 10,
}

function capProfileJson(value: unknown): string {
  // JSON profile lists (categories, certifications, languages, areas):
  // at most 100 entries, each a short string.
  if (Array.isArray(value)) {
    return JSON.stringify(value.slice(0, 100).map((v) => (typeof v === 'string' ? v.slice(0, 200) : v)))
  }
  return JSON.stringify(value)
}

export async function updateProProfile(db: D1Database, userId: string, fields: Record<string, unknown>): Promise<void> {
  const allowed = ['business_name', 'categories', 'service_area_zip', 'service_radius_mi', 'bio',
    'license_no', 'years_in_business', 'logo_key', 'banner_key', 'contact', 'visibility',
    'certifications']
  const jsonFields = new Set(['categories', 'certifications'])
  const sets: string[] = []; const args: unknown[] = []
  for (const k of allowed) {
    if (fields[k] === undefined) continue
    sets.push(`${k} = ?`)
    if (jsonFields.has(k)) args.push(capProfileJson(fields[k]))
    else if (typeof fields[k] === 'string' && PRO_PROFILE_STRING_CAPS[k]) args.push((fields[k] as string).slice(0, PRO_PROFILE_STRING_CAPS[k]))
    else args.push(fields[k])
  }
  if (!sets.length) return
  sets.push('updated_at = ?'); args.push(nowIso(), userId)
  await db.prepare(`UPDATE pro_profiles SET ${sets.join(', ')} WHERE user_id = ?`).bind(...args).run()
}

export async function addProfilePhoto(db: D1Database, proId: string, key: string, caption?: string): Promise<void> {
  await db.prepare('INSERT INTO profile_photos (id, pro_id, key, caption) VALUES (?, ?, ?, ?)')
    .bind(uuid(), proId, key, caption ?? null).run()
}

export async function listProfilePhotos(db: D1Database, proId: string) {
  const { results } = await db.prepare(
    `SELECT pp.*, m.mime AS mime
     FROM profile_photos pp
     LEFT JOIN media m ON m.key = pp.key
     WHERE pp.pro_id = ?
     ORDER BY pp.sort, pp.created_at`,
  ).bind(proId).all<any>()
  return results ?? []
}

// Delete a portfolio photo (ownership enforced by pro_id). Returns the R2 key so the
// caller can delete the underlying object, or null if no row matched.
export async function deleteProfilePhoto(db: D1Database, id: string, proId: string): Promise<string | null> {
  const row = await db.prepare('SELECT key FROM profile_photos WHERE id = ? AND pro_id = ?')
    .bind(id, proId).first<{ key: string }>()
  if (!row) return null
  await db.prepare('DELETE FROM profile_photos WHERE id = ? AND pro_id = ?').bind(id, proId).run()
  return row.key
}

// ── Pro verification (optional profile badge; auto-granted from basics) ───────
export async function getVerification(db: D1Database, userId: string) {
  return db.prepare('SELECT * FROM pro_verifications WHERE user_id = ?').bind(userId).first<any>()
}

/** Legacy submit path kept for realtor license review flows that still call it. */
export async function submitVerification(
  db: D1Database, userId: string,
  d: { tier: number; license_number?: string | null; insurance_key?: string | null; business_license_key?: string | null; other_keys?: string[] },
): Promise<void> {
  const otherKeys = JSON.stringify(d.other_keys ?? [])
  const existing = await getVerification(db, userId)
  if (existing) {
    await db.prepare(
      `UPDATE pro_verifications SET tier=?, status='pending',
              license_number=COALESCE(?, license_number),
              insurance_key=COALESCE(?, insurance_key),
              business_license_key=COALESCE(?, business_license_key),
              other_keys=CASE WHEN ? = '[]' THEN other_keys ELSE ? END,
              notes=NULL, reviewer_id=NULL,
              submitted_at=?, reviewed_at=NULL WHERE user_id=?`,
    ).bind(d.tier, d.license_number ?? null, d.insurance_key ?? null, d.business_license_key ?? null,
      otherKeys, otherKeys, nowIso(), userId).run()
  } else {
    await db.prepare(
      `INSERT INTO pro_verifications (id, user_id, tier, status, license_number, insurance_key, business_license_key, other_keys)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
    ).bind(uuid(), userId, d.tier, d.license_number ?? null, d.insurance_key ?? null, d.business_license_key ?? null, otherKeys).run()
  }
  await db.prepare("UPDATE pro_profiles SET verified_status='pending', verified_tier=?, updated_at=? WHERE user_id=?")
    .bind(d.tier, nowIso(), userId).run()
}

/**
 * Instant Profile Verified badge for pros when name + business name + phone are filled.
 * No license docs or admin approval — badge is a profile bonus only.
 */
export async function autoApproveProBadge(
  db: D1Database, userId: string,
): Promise<{ ok: true; already?: boolean } | { error: string; missing?: string[] }> {
  const user = await db.prepare(
    'SELECT full_name, phone, role FROM users WHERE id = ? AND deleted_at IS NULL',
  ).bind(userId).first<{ full_name: string | null; phone: string | null; role: string }>()
  if (!user || user.role !== 'pro') return { error: 'Only service pros can request this badge.' }

  const prof = await db.prepare(
    'SELECT business_name FROM pro_profiles WHERE user_id = ?',
  ).bind(userId).first<{ business_name: string | null }>()

  // #100: the grant bar and the live payload check share one
  // definition (services/proVisibility), so they can never drift.
  const missing = proBadgeMissing({ full_name: user.full_name, business_name: prof?.business_name, phone: user.phone })
  if (missing.length) {
    return {
      error: `Add your ${missing.join(', ')} in Settings before getting the Profile Verified badge.`,
      missing,
    }
  }

  const existing = await getVerification(db, userId)
  if (existing?.status === 'approved') return { ok: true, already: true }

  const ts = nowIso()
  if (existing) {
    await db.prepare(
      `UPDATE pro_verifications SET tier=1, status='approved', notes=?, reviewer_id=NULL,
              submitted_at=?, reviewed_at=? WHERE user_id=?`,
    ).bind('Auto-approved: profile basics complete', ts, ts, userId).run()
  } else {
    await db.prepare(
      `INSERT INTO pro_verifications (id, user_id, tier, status, license_number, insurance_key, business_license_key, other_keys, notes, submitted_at, reviewed_at)
       VALUES (?, ?, 1, 'approved', NULL, NULL, NULL, '[]', ?, ?, ?)`,
    ).bind(uuid(), userId, 'Auto-approved: profile basics complete', ts, ts).run()
  }
  await db.prepare("UPDATE pro_profiles SET verified_status='approved', verified_tier=1, updated_at=? WHERE user_id=?")
    .bind(ts, userId).run()
  return { ok: true }
}

/** Approved + pending badges for admin revoke/history (auto-approve means little stays pending). */
export async function listPendingVerifications(db: D1Database, status?: string) {
  const one = status === 'pending' || status === 'approved' || status === 'denied' ? status : ''
  const where = one ? 'v.status = ?' : "v.status IN ('pending', 'approved', 'denied')"
  const stmt = db.prepare(
    `SELECT v.*, u.full_name, u.email, u.phone, u.role AS user_role,
            COALESCE(NULLIF(pp.business_name, ''), u.full_name) AS business_name
     FROM pro_verifications v JOIN users u ON u.id = v.user_id
     LEFT JOIN pro_profiles pp ON pp.user_id = v.user_id
     WHERE ${where}
     ORDER BY CASE v.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, v.submitted_at DESC
     LIMIT 200`,
  )
  const { results } = await (one ? stmt.bind(one) : stmt).all<any>()
  return results ?? []
}
export async function getVerificationById(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM pro_verifications WHERE id = ?').bind(id).first<any>()
}
export async function reviewVerification(
  db: D1Database, id: string, status: 'approved' | 'denied', reviewerId: string, notes?: string,
  fromStatus: 'pending' | 'approved' = 'pending',
): Promise<any | null> {
  const v = await getVerificationById(db, id)
  if (!v) return null
  // Approve and a first deny both require pending, so only one of those races can write.
  // Revoking a badge is a separate transition and must still see status = 'approved'.
  const from = status === 'denied' && fromStatus === 'approved'
    ? "status = 'approved'"
    : "status = 'pending'"
  const updated = await db.prepare(
    `UPDATE pro_verifications SET status=?, reviewer_id=?, notes=?, reviewed_at=? WHERE id=? AND ${from}`,
  ).bind(status, reviewerId, notes ?? null, nowIso(), id).run()
  if ((updated.meta?.changes ?? 0) < 1) return null
  const profileStatus = status === 'approved' ? 'approved' : 'none'
  // A later approve/revoke may already have moved this verification. Do not
  // paint the badge from the status this request wrote if that is no longer true.
  await db.prepare(
    `UPDATE pro_profiles SET verified_status=?, verified_tier=?, updated_at=?
     WHERE user_id=? AND EXISTS (
       SELECT 1 FROM pro_verifications WHERE id=? AND status=?
     )`,
  ).bind(profileStatus, status === 'approved' ? v.tier : 0, nowIso(), v.user_id, id, status).run()
  return v
}
export async function listAdminEmails(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare("SELECT email FROM users WHERE role='admin' AND deleted_at IS NULL")
    .all<{ email: string }>()
  return (results ?? []).map((r) => r.email)
}

/** Local/dev only: skip verification gates when Stripe is not live.
 *  Production never auto-verifies — even with sk_test — so trust badges stay honest. */
function stubBillingMode(env?: { STRIPE_SECRET_KEY?: string; WORKER_ENV?: string }): boolean {
  const key = env?.STRIPE_SECRET_KEY || ''
  if (key.startsWith('sk_live')) return false
  const envName = (env?.WORKER_ENV || '').toLowerCase()
  return envName !== 'production'
}

// A realtor is "verified" once their license submission is admin-approved. Gates the
// realtor's ability to add clients, post projects, and message (see the route checks).
export async function isRealtorVerified(
  db: D1Database, userId: string, env?: { STRIPE_SECRET_KEY?: string },
): Promise<boolean> {
  if (stubBillingMode(env)) return true
  const row = await db.prepare('SELECT status FROM pro_verifications WHERE user_id = ?')
    .bind(userId).first<{ status: string }>()
  return !!row && row.status === 'approved'
}

// Denormalize a realtor's verification outcome onto their profile for the public badge.
export async function setRealtorVerifiedStatus(
  db: D1Database,
  userId: string,
  status: string,
  onlyIf?: { verificationId: string; status: string },
): Promise<void> {
  if (onlyIf) {
    await db.prepare(
      `UPDATE realtor_profiles SET verified_status = ?, updated_at = ?
       WHERE user_id = ? AND EXISTS (
         SELECT 1 FROM pro_verifications WHERE id = ? AND status = ?
       )`,
    ).bind(status, nowIso(), userId, onlyIf.verificationId, onlyIf.status).run()
    return
  }
  await db.prepare('UPDATE realtor_profiles SET verified_status = ?, updated_at = ? WHERE user_id = ?')
    .bind(status, nowIso(), userId).run()
}

// ── Services registry (source of truth for marketplace categories) ───────────
export interface ServiceRow {
  id: string; name: string; category_group: string; icon: string
  requires_verification: number; status: string; created_by: string | null; sort: number; created_at: string
}
export async function listServices(db: D1Database, opts?: { status?: string; all?: boolean }): Promise<ServiceRow[]> {
  let sql = 'SELECT * FROM services'; const args: unknown[] = []
  if (opts?.status) { sql += ' WHERE status = ?'; args.push(opts.status) }
  else if (!opts?.all) sql += " WHERE status = 'approved'"
  sql += ' ORDER BY sort, name'
  const { results } = await db.prepare(sql).bind(...args).all<ServiceRow>()
  return results ?? []
}
export async function getServiceById(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM services WHERE id = ?').bind(id).first<ServiceRow>()
}
export async function createCustomService(db: D1Database, rawName: string, createdBy: string): Promise<{ id: string; existing: boolean }> {
  // p419: an old service name is the renamed row, never a new custom service.
  const name = renamedServiceName(rawName)
  const existing = await db.prepare('SELECT id FROM services WHERE lower(name) = lower(?)').bind(name).first<{ id: string }>()
  if (existing) return { id: existing.id, existing: true }
  const id = uuid()
  await db.prepare(
    "INSERT INTO services (id, name, category_group, icon, requires_verification, status, created_by, sort) VALUES (?, ?, 'Custom', '🧰', 0, 'pending', ?, 999)",
  ).bind(id, name, createdBy).run()
  return { id, existing: false }
}
export async function setServiceStatus(db: D1Database, id: string, status: 'approved' | 'rejected'): Promise<boolean> {
  const res = await db.prepare(
    "UPDATE services SET status = ? WHERE id = ? AND status = 'pending'",
  ).bind(status, id).run()
  return (res.meta?.changes ?? 0) > 0
}
// Whether a pro has at least one service they can actually bid with. A category counts unless
// it's the literal "Other" placeholder or a registry service that is still pending / was rejected
// (custom services proposed at signup only unlock bidding once an admin approves them).
// Legacy category names that never entered the registry still count (grandfathered).
export async function proHasBiddableService(db: D1Database, proId: string): Promise<boolean> {
  const prof = await db.prepare('SELECT categories FROM pro_profiles WHERE user_id = ?')
    .bind(proId).first<{ categories: string }>()
  let cats: string[] = []
  try { cats = JSON.parse(prof?.categories ?? '[]') } catch { cats = [] }
  if (!cats.length) return false
  const { results } = await db.prepare("SELECT name FROM services WHERE status IN ('pending','rejected')")
    .all<{ name: string }>()
  const notApproved = new Set((results ?? []).map((r) => r.name.toLowerCase()))
  return cats.some((c) => {
    const n = String(c).toLowerCase().replace(/^[^a-z0-9]+/, '').trim() // strip any leading emoji
    return n && n !== 'other' && !notApproved.has(n)
  })
}

/** Junk It eligibility: the pro's profile lists the approved 'Junk removal' service. */
export async function proOffersJunkRemoval(db: D1Database, proId: string): Promise<boolean> {
  const prof = await db.prepare('SELECT categories FROM pro_profiles WHERE user_id = ?')
    .bind(proId).first<{ categories: string }>()
  let cats: string[] = []
  try { cats = JSON.parse(prof?.categories ?? '[]') } catch { cats = [] }
  return cats.some((cth) => String(cth).toLowerCase().replace(/^[^a-z0-9]+/, '').trim() === 'junk removal')
}

// ── Saved pros (property owner bookmarks) ──────────────────────────────────────────
export async function savePro(db: D1Database, homeownerId: string, proId: string): Promise<void> {
  const r = await db.prepare('INSERT OR IGNORE INTO saved_pros (homeowner_id, pro_id) VALUES (?, ?)')
    .bind(homeownerId, proId).run()
  if ((r.meta?.changes ?? 0) === 1) {
    await db.prepare('INSERT INTO profile_save_events (id, profile_user_id, saver_id) VALUES (?, ?, ?)')
      .bind(uuid(), proId, homeownerId).run()
  }
}
export async function unsavePro(db: D1Database, homeownerId: string, proId: string): Promise<void> {
  await db.prepare('DELETE FROM saved_pros WHERE homeowner_id = ? AND pro_id = ?')
    .bind(homeownerId, proId).run()
}
export async function listSavedProIds(db: D1Database, homeownerId: string): Promise<string[]> {
  const { results } = await db.prepare('SELECT pro_id FROM saved_pros WHERE homeowner_id = ?')
    .bind(homeownerId).all<{ pro_id: string }>()
  return (results ?? []).map((r) => r.pro_id)
}
export async function listSavedPros(db: D1Database, homeownerId: string) {
  const { results } = await db.prepare(
    `SELECT sp.pro_id AS user_id, sp.created_at AS saved_at,
            pp.business_name, pp.categories, pp.service_area_zip, pp.bio,
            pp.avg_rating, pp.rating_count, pp.logo_key, u.full_name
     FROM saved_pros sp
     JOIN users u ON u.id = sp.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = sp.pro_id
     WHERE sp.homeowner_id = ? AND u.status = 'active' ORDER BY sp.created_at DESC`,
  ).bind(homeownerId).all<any>()
  return results ?? []
}

// Pro name/business search (p248, search Build 1). The old q was one
// whole-phrase LIKE, so "Builder Bob", extra spaces, and "bob the
// builder." all missed a Pro who exists — and the backend filters q
// before the phone or website ever sees a row, so no app-side matcher
// could rescue them. Now every typed word must appear somewhere in the
// business name + person's name (plus the public service ZIP, p248c,
// name-gated below), in any order. Words stay substrings,
// so the partial searches the website already sends ("build", "bob")
// keep working; punctuation and apostrophe style are ignored on both
// sides, and % / _ are plain punctuation, never LIKE wildcards.
const PRO_NAME_FILLER = new Set(['realtor', 'realtors', 'pro', 'pros', 'near', 'nearby', 'in', 'me'])
const PRO_NAME_APOSTROPHES = ["'", '’', '‘', '`', '´', 'ʼ', '′']
const PRO_NAME_PUNCTUATION = [
  '.', ',', ';', ':', '!', '?', '(', ')', '[', ']', '{', '}', '<', '>',
  '"', '“', '”', '«', '»', '-', '–', '—', '―', '/', '\\', '|', '@', '#',
  '$', '%', '^', '*', '+', '=', '~', '_', '•', '·', '…', '\u00a0',
]

function proNameSearchTokens(q: string): string[] {
  let text = q.replace(/&/g, ' and ')
  for (const mark of PRO_NAME_APOSTROPHES) text = text.split(mark).join('')
  // SQLite LOWER folds ASCII only, so fold only A-Z here too: an accented
  // capital typed exactly as stored still matches, as it did under LIKE.
  text = text.replace(/[A-Z]/g, (c) => c.toLowerCase())
  const tokens = text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  // #91: fold accents off the typed words ('josé' → 'jose', 'núñez' →
  // 'nunez'); the stored side folds the same way in proFlattenCtes, so
  // an unaccented search finds 'José Núñez' and an exactly-accented
  // search still lands on the same folded form.
  return [...new Set(tokens.map((t) => t.normalize('NFD').replace(/\p{M}/gu, '').replace(/[A-Z]/g, (c) => c.toLowerCase())))]
}

/** #91: accented letter → folded base, for the stored-name flattening.
 * Uppercase forms fold straight to the lowercase base because SQLite
 * LOWER (which runs first) folds ASCII only. */
const PRO_NAME_ACCENT_FOLD: [string, string][] = [
  ['à', 'a'], ['á', 'a'], ['â', 'a'], ['ã', 'a'], ['ä', 'a'], ['å', 'a'], ['ā', 'a'], ['ă', 'a'], ['ą', 'a'],
  ['À', 'a'], ['Á', 'a'], ['Â', 'a'], ['Ã', 'a'], ['Ä', 'a'], ['Å', 'a'], ['Ā', 'a'], ['Ă', 'a'], ['Ą', 'a'],
  ['ç', 'c'], ['ć', 'c'], ['č', 'c'], ['Ç', 'c'], ['Ć', 'c'], ['Č', 'c'],
  ['ď', 'd'], ['đ', 'd'], ['Ď', 'd'], ['Đ', 'd'],
  ['è', 'e'], ['é', 'e'], ['ê', 'e'], ['ë', 'e'], ['ē', 'e'], ['ĕ', 'e'], ['ė', 'e'], ['ę', 'e'], ['ě', 'e'],
  ['È', 'e'], ['É', 'e'], ['Ê', 'e'], ['Ë', 'e'], ['Ē', 'e'], ['Ĕ', 'e'], ['Ė', 'e'], ['Ę', 'e'], ['Ě', 'e'],
  ['ğ', 'g'], ['Ğ', 'g'],
  ['ì', 'i'], ['í', 'i'], ['î', 'i'], ['ï', 'i'], ['ĩ', 'i'], ['ī', 'i'], ['ĭ', 'i'], ['į', 'i'], ['ı', 'i'],
  ['Ì', 'i'], ['Í', 'i'], ['Î', 'i'], ['Ï', 'i'], ['Ĩ', 'i'], ['Ī', 'i'], ['Ĭ', 'i'], ['Į', 'i'], ['İ', 'i'],
  ['ł', 'l'], ['Ł', 'l'],
  ['ñ', 'n'], ['ń', 'n'], ['Ñ', 'n'], ['Ń', 'n'],
  ['ò', 'o'], ['ó', 'o'], ['ô', 'o'], ['õ', 'o'], ['ö', 'o'], ['ø', 'o'], ['ō', 'o'], ['ŏ', 'o'], ['ő', 'o'],
  ['Ò', 'o'], ['Ó', 'o'], ['Ô', 'o'], ['Õ', 'o'], ['Ö', 'o'], ['Ø', 'o'], ['Ō', 'o'], ['Ŏ', 'o'], ['Ő', 'o'],
  ['ŕ', 'r'], ['ŕ', 'r'], ['ř', 'r'], ['Ŕ', 'r'], ['Ř', 'r'],
  ['ś', 's'], ['ş', 's'], ['š', 's'], ['Ś', 's'], ['Ş', 's'], ['Š', 's'],
  ['ţ', 't'], ['ť', 't'], ['Ţ', 't'], ['Ť', 't'],
  ['ù', 'u'], ['ú', 'u'], ['û', 'u'], ['ü', 'u'], ['ũ', 'u'], ['ū', 'u'], ['ŭ', 'u'], ['ů', 'u'], ['ű', 'u'], ['ų', 'u'],
  ['Ù', 'u'], ['Ú', 'u'], ['Û', 'u'], ['Ü', 'u'], ['Ũ', 'u'], ['Ū', 'u'], ['Ŭ', 'u'], ['Ů', 'u'], ['Ű', 'u'], ['Ų', 'u'],
  ['ý', 'y'], ['ÿ', 'y'], ['Ý', 'y'],
  ['æ', 'ae'], ['Æ', 'ae'], ['œ', 'oe'], ['Œ', 'oe'], ['ß', 'ss'],
]

/** Given fields, space-padded and lowercased, before flattening. */
function rawProSql(fields: string[]): string {
  return "LOWER(' ' || "
    + fields.map((f) => 'COALESCE(' + f + ", '')").join(" || ' ' || ")
    + " || ' ')"
}

function rawProNameSql(): string {
  return rawProSql(['pp.business_name', 'u.full_name'])
}

/** Name + the public service ZIP (p248c). Pros store no city column and
 * the worker has no ZIP-to-city dataset, so a typed city word cannot be
 * matched here yet; the private account address, bio, and categories
 * are deliberately never searchable. */
function rawProSearchSql(): string {
  return rawProSql(['pp.business_name', 'u.full_name', 'pp.service_area_zip'])
}

/**
 * Flatten punctuation/apostrophes in shallow CTE stages. D1 caps the
 * SQLite expression tree at depth 100, far below local SQLite: p248's
 * single ~53-REPLACE chain passed every local test, then production D1
 * rejected it ("Expression tree is too large") and every nonempty Pro
 * name search returned 500. Eight REPLACEs per stage keeps each
 * expression shallow while applying exactly the same replacements, in
 * the same order, still in SQL before LIMIT 100 — so eligibility,
 * category scope, rating order, and scale behaviour do not move.
 */
function proFlattenCtes() {
  const literal = (v: string) => "'" + v.replace(/'/g, "''") + "'"
  const ops = [
    ", '&', ' and '",
    ...PRO_NAME_APOSTROPHES.map((mark) => ', ' + literal(mark) + ", ''"),
    ...PRO_NAME_PUNCTUATION.map((mark) => ', ' + literal(mark) + ", ' '"),
    ...[9, 10, 13].map((code) => ', CHAR(' + code + "), ' '"),
    // #91: accent folds ride the same staged chain (8 ops per stage
    // keeps every expression under D1's depth cap; more stages, same
    // shallowness).
    ...PRO_NAME_ACCENT_FOLD.map(([from, to]) => ', ' + literal(from) + ', ' + literal(to)),
  ]
  const ctes: string[] = []
  let table = 'directory_base'
  let step = 0
  for (let i = 0; i < ops.length; i += 8) {
    step += 1
    const chunk = ops.slice(i, i + 8)
    const apply = (column: string) =>
      chunk.reduce((sql, op) => 'REPLACE(' + sql + op + ')', column)
    ctes.push(
      'pro_flat_' + step + ' AS (SELECT *, '
      + apply('pro_flat_name_' + (step - 1)) + ' AS pro_flat_name_' + step + ', '
      + apply('pro_flat_search_' + (step - 1)) + ' AS pro_flat_search_' + step
      + ' FROM ' + table + ')',
    )
    table = 'pro_flat_' + step
  }
  return {
    sql: ctes.join(', '), table,
    name: 'pro_flat_name_' + step, search: 'pro_flat_search_' + step,
  }
}

export async function listDirectoryPros(
  db: D1Database, category?: string, q?: string,
  opts: { stripeLive?: boolean; limit?: number; offset?: number; zip?: string } = {},
) {
  // Directory is public trust surface: live + active + minimum profile depth.
  // Empty shells (no trades / name / service ZIP) stay out of Find a Pro.
  const where = [
    "pp.visibility = 'live'",
    "u.status = 'active'",
    "pp.categories IS NOT NULL AND TRIM(pp.categories) NOT IN ('', '[]')",
    "LENGTH(TRIM(COALESCE(pp.business_name, u.full_name, ''))) > 0",
    "LENGTH(TRIM(COALESCE(pp.service_area_zip, ''))) >= 5",
  ]
  const args: unknown[] = []
  // Dec 16: paid eligibility in SQL, before LIMIT — unpaid rows can no
  // longer fill the first page and hide eligible Pros behind them.
  if (opts.stripeLive) {
    where.push("s.status IN ('active','trialing')")
    where.push("(s.current_period_end IS NULL OR s.current_period_end > strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
  }
  // An exact service (migration 0099) also shows Pros who picked its
  // parent trade — same map as lead matching, parent -> exact only.
  // Anything else keeps the single-name filter the website already uses.
  const categoryNames = category ? directoryCategoryNames(category) : []
  if (categoryNames.length) {
    // p455 (audit 82): match a WHOLE stored JSON element ('%"roofing"%'),
    // never a bare substring — '%roofing%' also matched "Waterproofing"
    // (…p-roofing), so a Roofing search showed waterproofing-only Pros.
    // Stored categories are JSON arrays (JSON.stringify on save; legacy
    // rows are healed to that shape), and SQLite LIKE is ASCII
    // case-insensitive, so the quoted-element pattern is exact.
    where.push('(' + categoryNames.map(() => "pp.categories LIKE ? ESCAPE '\\'").join(' OR ') + ')')
    args.push(...categoryNames.map((name) => sqlLikeContains('"' + name + '"')))
  } else if (category) { where.push("pp.categories LIKE ? ESCAPE '\\'"); args.push(sqlLikeContains('"' + category + '"')) }
  // p455 (audit 86): no-center ZIP fallback. When the client's ZIP-center
  // lookup failed it sends zip with no lat/lng; filtering same-ZIP in
  // SQL (before the page cut) guarantees Pros in that ZIP can show,
  // instead of same-ZIP rows having to survive the top-rated page first.
  const zipOnly = String(opts.zip ?? '').trim()
  if (/^\d{5}$/.test(zipOnly)) {
    where.push('pp.service_area_zip = ?')
    args.push(zipOnly)
  }
  const runDirectoryQuery = async (needles?: string[]) => {
    // Tiebreak by newest so fresh (still-unrated) pros surface deterministically instead of
    // landing in arbitrary order at the very end — and a high LIMIT so they're never cut.
    // cover_key/photo_count let the directory show a pro's actual work instead of an
    // avatar circle. Both read existing rows — no new storage, no behaviour change.
    const columns = (person: string, subStatus: string, railCols: string) =>
      `pp.user_id, pp.business_name, pp.categories, pp.service_area_zip, pp.bio,
              pp.avg_rating, pp.rating_count, pp.logo_key, pp.banner_key, pp.verified_status,
              pp.verified_tier, pp.years_in_business, ${railCols},
              (SELECT ph.key FROM profile_photos ph
                 LEFT JOIN media m ON m.key = ph.key
                WHERE ph.pro_id = pp.user_id AND (m.mime IS NULL OR m.mime LIKE 'image/%')
                ORDER BY ph.sort, ph.created_at LIMIT 1) AS cover_key,
              (SELECT COUNT(*) FROM profile_photos ph2 WHERE ph2.pro_id = pp.user_id) AS photo_count,
              (SELECT COUNT(*) FROM bookings bk WHERE bk.pro_id = pp.user_id AND bk.status = 'completed') AS jobs_completed,
              ${person}.full_name, ${person}.lat, ${person}.lng, ${person}.phone AS badge_phone, ${person}.email AS account_email,
              ${subStatus} AS sub_status`
    const from = `FROM pro_profiles pp
       JOIN users u ON u.id = pp.user_id
       LEFT JOIN subscriptions s ON s.user_id = pp.user_id
       WHERE ${where.join(' AND ')}`
    const pageLimit = Math.min(2000, Math.max(1, Math.floor(opts.limit ?? 100)))
    const pageOffset = Math.max(0, Math.floor(opts.offset ?? 0))
    // #103: user_id is the final tiebreak — rating + count + created_at
    // can all tie, and an unstable order makes offset pages repeat or
    // skip people mid-scroll.
    const order = 'ORDER BY pp.avg_rating DESC, pp.rating_count DESC, pp.created_at DESC, pp.user_id ASC LIMIT ? OFFSET ?'
    if (needles?.length) {
      // Every needle must appear in the flattened name + service ZIP,
      // and at least one needle must hit the name itself (p248c): that
      // is what lets "Bob 02908" through in any order while a ZIP alone
      // still returns nobody. One bound JSON array (twice), so a long
      // typed name never runs into a bind limit, and the filter still
      // happens in SQL before the LIMIT. Flattening is staged in CTEs
      // for D1's expression-depth cap — see proFlattenCtes.
      const flat = proFlattenCtes()
      const { results } = await db.prepare(
        `WITH directory_base AS (
           SELECT pp.user_id, pp.business_name, pp.categories, pp.service_area_zip, pp.bio,
                  pp.avg_rating, pp.rating_count, pp.logo_key, pp.banner_key, pp.verified_status,
                  pp.verified_tier, pp.years_in_business, pp.created_at,
                  u.full_name, u.lat, u.lng, u.phone, u.email, CASE WHEN s.status IN ('active','trialing') AND s.current_period_end IS NOT NULL AND s.current_period_end <= strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 'canceled' ELSE s.status END AS sub_status,
                  s.stripe_subscription_id AS sub_stripe_id, s.source AS sub_source, s.external_id AS sub_external_id,
                  ${rawProNameSql()} AS pro_flat_name_0,
                  ${rawProSearchSql()} AS pro_flat_search_0
           ${from}
         ), ${flat.sql}
         SELECT ${columns('pp', 'pp.sub_status', 'pp.sub_stripe_id, pp.sub_source, pp.sub_external_id')}
         FROM ${flat.table} pp
         WHERE NOT EXISTS (SELECT 1 FROM json_each(?) AS search_needle
                 WHERE INSTR(pp.${flat.search}, search_needle.value) = 0)
           AND EXISTS (SELECT 1 FROM json_each(?) AS name_needle
                 WHERE INSTR(pp.${flat.name}, name_needle.value) > 0)
         ${order}`,
      ).bind(...args, JSON.stringify(needles), JSON.stringify(needles), pageLimit, pageOffset).all<any>()
      return results ?? []
    }
    const { results } = await db.prepare(
      `SELECT ${columns('u', "CASE WHEN s.status IN ('active','trialing') AND s.current_period_end IS NOT NULL AND s.current_period_end <= strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 'canceled' ELSE s.status END", "s.stripe_subscription_id AS sub_stripe_id, s.source AS sub_source, s.external_id AS sub_external_id")}
       ${from}
       ${order}`,
    ).bind(...args, pageLimit, pageOffset).all<any>()
    return results ?? []
  }

  if (!q?.trim()) return runDirectoryQuery()
  const tokens = proNameSearchTokens(q)
  // Punctuation alone names nobody; never widen it to the whole directory.
  if (!tokens.length) return []
  const meaningful = tokens.filter((t) => !PRO_NAME_FILLER.has(t))
  // No filler, or nothing but filler ("pro" alone still finds Professional
  // Plumbing, as the old substring search did): search the words as typed.
  if (!meaningful.length || meaningful.length === tokens.length) {
    return runDirectoryQuery(tokens)
  }
  // Filler next to a real name is only safe to drop when it is not part of
  // a listed name in this scope, so try every word first — filler as a
  // whole word, so "Pro Plumbing" means that business, not Professional
  // Plumbing, and "in" never hides inside King. The exact pass counts only
  // rows the route will actually list: SQL can still return a QA fixture,
  // an incomplete row, or (Stripe live) an unpaid Pro, and counting one
  // of those would suppress the fallback and hand back an empty list.
  // Only when no listed row carries the filler does the search fall back
  // to the meaningful words ("Bob near me" -> Bob). Same eligibility,
  // category, order, and limit on both passes.
  const exact = await runDirectoryQuery(
    tokens.map((t) => (PRO_NAME_FILLER.has(t) ? ' ' + t + ' ' : t)),
  )
  const exactListed = exact.some(
    (row: any) => isListedDirectoryProRow(row, !!opts.stripeLive),
  )
  return exactListed ? exact : runDirectoryQuery(meaningful)
}

// ── Realtor profile, leads & directory (module 12) ────────────────────────────

export async function getRealtorProfile(db: D1Database, userId: string) {
  return db.prepare(
    `SELECT rp.*, u.full_name, u.email, u.address
     FROM realtor_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.user_id = ?`,
  ).bind(userId).first<any>()
}

// Self-heal: a realtor account whose profile row is missing (partial signup write) loads an
// empty settings form, saves into nothing, and never appears in the directory. Ensure the row
// exists before any own-profile read/write.
export async function ensureRealtorProfile(db: D1Database, userId: string): Promise<void> {
  await db.prepare("INSERT OR IGNORE INTO realtor_profiles (user_id, visibility) VALUES (?, 'hidden')")
    .bind(userId).run()
}

export async function ensureProProfile(db: D1Database, userId: string): Promise<void> {
  await db.prepare('INSERT OR IGNORE INTO pro_profiles (user_id) VALUES (?)').bind(userId).run()
}

export async function updateRealtorProfile(db: D1Database, userId: string, fields: Record<string, unknown>): Promise<void> {
  // Directory completeness (Gabriel, Nov 24): a realtor is publicly listed
  // only once brokerage + service areas are filled in. A save that completes
  // the profile flips it live automatically — unless the same save explicitly
  // chooses a visibility (a deliberate hide/show always wins).
  const completeRow = (r: any): boolean => {
    if (!r || !String(r.brokerage ?? '').trim()) return false
    try {
      const a = typeof r.areas_served === 'string' ? JSON.parse(r.areas_served) : r.areas_served
      return validAreas(a).length > 0
    } catch { return false }
  }
  const beforeRow = fields.visibility === undefined
    ? await db.prepare('SELECT brokerage, areas_served, visibility, visibility_chosen_at FROM realtor_profiles WHERE user_id = ?')
      .bind(userId).first<any>()
    : null
  const allowed = ['headline', 'bio', 'brokerage', 'areas_served', 'years_experience',
    'languages', 'photo_key', 'contact', 'visibility', 'banner_key', 'website', 'public_email',
    'public_phone', 'show_phone', 'areas_geo', 'deals_closed_before']
  const jsonFields = ['areas_served', 'languages', 'areas_geo']
  const sets: string[] = []; const args: unknown[] = []
  for (const k of allowed) {
    if (fields[k] === undefined) continue
    sets.push(`${k} = ?`)
    if (k === 'show_phone') args.push(fields[k] ? 1 : 0)
    else if (jsonFields.includes(k)) args.push(capProfileJson(fields[k]))
    else if (typeof fields[k] === 'string' && REALTOR_PROFILE_STRING_CAPS[k]) args.push((fields[k] as string).slice(0, REALTOR_PROFILE_STRING_CAPS[k]))
    else args.push(fields[k])
  }
  if (!sets.length) return
  // #189: an explicit visibility write is a CHOICE — stamp it so the
  // completion flip below never overrides it on a later save.
  if (fields.visibility !== undefined) {
    sets.push('visibility_chosen_at = ?'); args.push(nowIso())
  }
  sets.push('updated_at = ?'); args.push(nowIso(), userId)
  await db.prepare(`UPDATE realtor_profiles SET ${sets.join(', ')} WHERE user_id = ?`).bind(...args).run()
  if (beforeRow && beforeRow.visibility === 'hidden' && !completeRow(beforeRow) && !beforeRow.visibility_chosen_at) {
    const afterRow = await db.prepare('SELECT brokerage, areas_served FROM realtor_profiles WHERE user_id = ?')
      .bind(userId).first<any>()
    if (completeRow(afterRow)) {
      await db.prepare("UPDATE realtor_profiles SET visibility = 'live', updated_at = ? WHERE user_id = ?")
        .bind(nowIso(), userId).run()
    }
  }
}

export async function incrementRealtorViews(db: D1Database, realtorId: string, ipHash?: string): Promise<void> {
  await db.prepare('INSERT INTO profile_views (id, profile_user_id, viewer_ip_hash) VALUES (?, ?, ?)')
    .bind(uuid(), realtorId, ipHash ?? null).run()
  await db.prepare('UPDATE realtor_profiles SET view_count = view_count + 1 WHERE user_id = ?').bind(realtorId).run()
}

export async function createRealtorLead(
  db: D1Database,
  d: { realtor_id: string; name: string; contact: string; intent: string; message?: string; user_id?: string | null },
): Promise<{ id: string; created: boolean }> {
  // Accidental-duplicate guard: an identical submission (same realtor,
  // contact, intent, and message) inside 10 minutes is the same inquiry
  // sent twice — return the original instead of storing a copy. Separate
  // inquiries from the same person are untouched.
  const dupe = await db.prepare(
    `SELECT id FROM realtor_leads
     WHERE realtor_id = ? AND contact = ? AND intent = ?
       AND IFNULL(message, '') = IFNULL(?, '')
       AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(d.realtor_id, d.contact, d.intent, d.message ?? null).first<any>()
  if (dupe?.id) return { id: String(dupe.id), created: false }
  const id = uuid()
  await db.prepare(
    'INSERT INTO realtor_leads (id, realtor_id, name, contact, intent, message, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, d.realtor_id, d.name, d.contact, d.intent, d.message ?? null, d.user_id ?? null).run()
  return { id, created: true }
}

// An inquiry counts as answered when the realtor who received it sends
// a message to the person who sent it. Only that realtor's sends match:
// the update keys on (realtor_id = sender, user_id = the other party).
export async function markRealtorLeadsResponded(db: D1Database, realtorId: string, userId: string): Promise<void> {
  // Best-effort bookkeeping on the message-send path: marking inquiries
  // must never fail a message that was stored, so any error is swallowed.
  try {
    await db.prepare(
      "UPDATE realtor_leads SET responded_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE realtor_id = ? AND user_id = ? AND responded_at IS NULL",
    ).bind(realtorId, userId).run()
  } catch { /* the message itself already landed */ }
}

export async function listRealtorLeads(db: D1Database, realtorId: string) {
  const { results } = await db.prepare(
    'SELECT * FROM realtor_leads WHERE realtor_id = ? ORDER BY created_at DESC LIMIT 200',
  ).bind(realtorId).all<any>()
  return results ?? []
}

export async function listDirectoryRealtors(db: D1Database, opts: { limit?: number; offset?: number } = {}) {
  // Directory eligibility (Gabriel, Nov 24 — the license-review system is
  // removed entirely): every active, paying realtor with a live, COMPLETE
  // profile (brokerage + service areas filled in) is listed. A realtor who
  // pays but leaves setup early stays unlisted until they finish — the
  // account and all paid tools work from the moment payment lands.
  // Paying = a membership row that is active/trialing with an unexpired period;
  // an expired member disappears from discovery until they renew (data is kept).
  const { results } = await db.prepare(
    `SELECT rp.user_id, rp.headline, rp.brokerage, rp.specialties, rp.areas_served, rp.areas_geo,
            rp.years_experience, rp.photo_key, rp.view_count,
            sub.stripe_subscription_id AS sub_stripe_id, sub.source AS sub_source, sub.external_id AS sub_external_id,
            u.full_name, u.email AS account_email
     FROM realtor_profiles rp
     JOIN users u ON u.id = rp.user_id
     JOIN subscriptions sub ON sub.user_id = rp.user_id
     WHERE rp.visibility = 'live' AND u.status = 'active'
       AND TRIM(COALESCE(rp.brokerage, '')) <> ''
       AND CASE WHEN rp.areas_served LIKE '[%]' THEN json_array_length(rp.areas_served) ELSE 0 END > 0
       AND sub.status IN ('active', 'trialing')
       AND (sub.current_period_end IS NULL OR sub.current_period_end > strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
     ORDER BY rp.years_experience DESC, rp.created_at DESC, rp.user_id ASC LIMIT ? OFFSET ?`,
  ).bind(
    Math.min(2000, Math.max(1, Math.floor(opts.limit ?? 100))),
    Math.max(0, Math.floor(opts.offset ?? 0)),
  ).all<any>()
  return results ?? []
}

// ── Realtor portfolio photos ──────────────────────────────────────────────────
export async function addRealtorPhoto(db: D1Database, realtorId: string, key: string, caption?: string): Promise<string> {
  const id = uuid()
  await db.prepare('INSERT INTO realtor_photos (id, realtor_id, key, caption) VALUES (?, ?, ?, ?)')
    .bind(id, realtorId, key, caption ?? null).run()
  return id
}

export async function listRealtorPhotos(db: D1Database, realtorId: string) {
  const { results } = await db.prepare(
    `SELECT rp.*, m.mime AS mime
     FROM realtor_photos rp
     LEFT JOIN media m ON m.key = rp.key
     WHERE rp.realtor_id = ?
     ORDER BY rp.sort, rp.created_at`,
  ).bind(realtorId).all<any>()
  return results ?? []
}

export async function deleteRealtorPhoto(db: D1Database, id: string, realtorId: string): Promise<string | null> {
  const row = await db.prepare('SELECT key FROM realtor_photos WHERE id = ? AND realtor_id = ?')
    .bind(id, realtorId).first<{ key: string }>()
  if (!row) return null
  await db.prepare('DELETE FROM realtor_photos WHERE id = ? AND realtor_id = ?').bind(id, realtorId).run()
  return row.key
}

// ── Realtor property listings (manual showcase, no MLS) ───────────────────────
export async function listRealtorListings(db: D1Database, realtorId: string, opts?: { includeHidden?: boolean }) {
  const includeHidden = !!opts?.includeHidden
  const { results } = await db.prepare(
    `SELECT * FROM realtor_listings
     WHERE realtor_id = ?
       AND (? = 1 OR status != 'hidden')
     ORDER BY sort, created_at DESC`,
  ).bind(realtorId, includeHidden ? 1 : 0).all<any>()
  return results ?? []
}

export async function getRealtorListing(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM realtor_listings WHERE id = ?').bind(id).first<any>()
}

export async function createRealtorListing(
  db: D1Database,
  realtorId: string,
  d: {
    title: string; subtitle?: string | null; price_label?: string | null
    beds?: number | null; baths?: number | null; sqft?: number | null
    status?: string; blurb?: string | null; cover_key?: string | null; sort?: number
  },
): Promise<string> {
  const id = uuid()
  const status = d.status && ['active', 'pending', 'sold', 'hidden'].includes(d.status) ? d.status : 'active'
  await db.prepare(
    `INSERT INTO realtor_listings
      (id, realtor_id, title, subtitle, price_label, beds, baths, sqft, status, blurb, cover_key, sort)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, realtorId, d.title, d.subtitle ?? null, d.price_label ?? null,
    d.beds ?? null, d.baths ?? null, d.sqft ?? null, status,
    d.blurb ?? null, d.cover_key ?? null, d.sort ?? 0,
  ).run()
  return id
}

export async function updateRealtorListing(
  db: D1Database, id: string, realtorId: string, fields: Record<string, unknown>,
): Promise<boolean> {
  const allowed = ['title', 'subtitle', 'price_label', 'beds', 'baths', 'sqft', 'status', 'blurb', 'cover_key', 'sort']
  const sets: string[] = []; const args: unknown[] = []
  for (const k of allowed) {
    if (fields[k] === undefined) continue
    if (k === 'status' && !['active', 'pending', 'sold', 'hidden'].includes(String(fields[k]))) continue
    sets.push(`${k} = ?`); args.push(fields[k])
  }
  if (!sets.length) return false
  sets.push('updated_at = ?'); args.push(nowIso(), id, realtorId)
  const res = await db.prepare(
    `UPDATE realtor_listings SET ${sets.join(', ')} WHERE id = ? AND realtor_id = ?`,
  ).bind(...args).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function deleteRealtorListing(db: D1Database, id: string, realtorId: string): Promise<boolean> {
  // Confirm ownership before touching photos. Deleting photos by listing id first
  // wiped another realtor's photos and then returned "not found".
  const owned = await db.prepare(
    'SELECT id FROM realtor_listings WHERE id = ? AND realtor_id = ?',
  ).bind(id, realtorId).first<{ id: string }>()
  if (!owned) return false
  // p455 (audit 183): ONE atomic batch, listing before photos. The old
  // order deleted the photos first and then hit the FK from
  // realtor_consult_requests.listing_id (0095, no cascade) — the delete
  // failed and the listing stayed live with its photos already gone.
  // Consult requests are the homeowner's record: unlink, never delete.
  // A batch is transactional in D1, so a failed delete changes nothing.
  const results = await db.batch([
    db.prepare('UPDATE realtor_consult_requests SET listing_id = NULL WHERE listing_id = ?').bind(id),
    db.prepare('DELETE FROM realtor_listings WHERE id = ? AND realtor_id = ?').bind(id, realtorId),
    db.prepare('DELETE FROM realtor_listing_photos WHERE listing_id = ?').bind(id),
  ])
  return (results[1]?.meta?.changes ?? 0) > 0
}

export async function listRealtorListingPhotos(db: D1Database, listingId: string) {
  const { results } = await db.prepare(
    `SELECT lp.*, m.mime AS mime
     FROM realtor_listing_photos lp
     LEFT JOIN media m ON m.key = lp.key
     WHERE lp.listing_id = ?
     ORDER BY lp.sort, lp.created_at`,
  ).bind(listingId).all<any>()
  return results ?? []
}

// Listing photos only (Gabriel, Dec 17: more than 10, decision 30).
// Buy & Sell stays at 10, project and Junk It caps are their own, and
// the portfolio is uncapped -- none of them read this number.
export const REALTOR_LISTING_PHOTO_LIMIT = 30

/**
 * Add one listing photo, or null when the listing is already at the
 * limit. The cap lives inside the INSERT itself, so two racing adds
 * cannot both pass a separate count check, and the new row always
 * appends last: sort used to default to 0, which dropped a photo
 * added after a reorder into second place. A legacy listing already
 * over the limit keeps every photo (reads never truncate); adds stay
 * refused until it is back under the limit.
 */
export async function addRealtorListingPhoto(
  db: D1Database, listingId: string, key: string, caption?: string,
): Promise<string | null> {
  const id = uuid()
  const res = await db.prepare(
    `INSERT INTO realtor_listing_photos (id, listing_id, key, caption, sort)
     SELECT ?, ?, ?, ?,
            COALESCE((SELECT MAX(sort) FROM realtor_listing_photos WHERE listing_id = ?), -1) + 1
     WHERE (SELECT COUNT(*) FROM realtor_listing_photos WHERE listing_id = ?) < ?`,
  ).bind(
    id, listingId, key, caption ?? null, listingId, listingId,
    REALTOR_LISTING_PHOTO_LIMIT,
  ).run()
  if ((res.meta?.changes ?? 0) === 0) return null
  // Promote first photo to cover when none set. Only on a real insert:
  // a refused add must not move the cover either.
  await db.prepare(
    `UPDATE realtor_listings SET cover_key = COALESCE(cover_key, ?), updated_at = ?
     WHERE id = ?`,
  ).bind(key, nowIso(), listingId).run()
  return id
}

export async function deleteRealtorListingPhoto(
  db: D1Database, photoId: string, realtorId: string,
): Promise<string | null> {
  const row = await db.prepare(
    `SELECT lp.key, lp.listing_id, l.cover_key
     FROM realtor_listing_photos lp
     JOIN realtor_listings l ON l.id = lp.listing_id
     WHERE lp.id = ? AND l.realtor_id = ?`,
  ).bind(photoId, realtorId).first<{ key: string; listing_id: string; cover_key: string | null }>()
  if (!row) return null
  await db.prepare('DELETE FROM realtor_listing_photos WHERE id = ?').bind(photoId).run()
  if (row.cover_key === row.key) {
    const next = await db.prepare(
      'SELECT key FROM realtor_listing_photos WHERE listing_id = ? ORDER BY sort, created_at LIMIT 1',
    ).bind(row.listing_id).first<{ key: string }>()
    await db.prepare('UPDATE realtor_listings SET cover_key = ?, updated_at = ? WHERE id = ?')
      .bind(next?.key ?? null, nowIso(), row.listing_id).run()
  }
  return row.key
}

// ── Saved realtors ────────────────────────────────────────────────────────────
export async function saveRealtor(db: D1Database, homeownerId: string, realtorId: string): Promise<void> {
  const r = await db.prepare('INSERT OR IGNORE INTO saved_realtors (homeowner_id, realtor_id) VALUES (?, ?)')
    .bind(homeownerId, realtorId).run()
  if ((r.meta?.changes ?? 0) === 1) {
    await db.prepare('INSERT INTO profile_save_events (id, profile_user_id, saver_id) VALUES (?, ?, ?)')
      .bind(uuid(), realtorId, homeownerId).run()
  }
}
export async function unsaveRealtor(db: D1Database, homeownerId: string, realtorId: string): Promise<void> {
  await db.prepare('DELETE FROM saved_realtors WHERE homeowner_id = ? AND realtor_id = ?')
    .bind(homeownerId, realtorId).run()
}
export async function listSavedRealtorIds(db: D1Database, homeownerId: string): Promise<string[]> {
  const { results } = await db.prepare('SELECT realtor_id FROM saved_realtors WHERE homeowner_id = ?')
    .bind(homeownerId).all<{ realtor_id: string }>()
  return (results ?? []).map((r) => r.realtor_id)
}
export async function listSavedRealtors(db: D1Database, homeownerId: string) {
  const { results } = await db.prepare(
    `SELECT sr.realtor_id AS user_id, sr.created_at AS saved_at,
            rp.brokerage, rp.specialties, rp.areas_served,
            rp.years_experience, rp.photo_key,
            CASE WHEN v.status = 'approved' THEN 'approved' ELSE 'none' END AS verified_status,
            u.full_name, u.status AS account_status
     FROM saved_realtors sr
     JOIN users u ON u.id = sr.realtor_id
     LEFT JOIN realtor_profiles rp ON rp.user_id = sr.realtor_id
     LEFT JOIN pro_verifications v ON v.user_id = sr.realtor_id
     WHERE sr.homeowner_id = ? AND u.status = 'active'
     ORDER BY sr.created_at DESC`,
  ).bind(homeownerId).all<any>()
  return results ?? []
}

// ── Realtor availability & consult requests ───────────────────────────────────
export async function getRealtorAvailability(db: D1Database, realtorId: string) {
  return db.prepare('SELECT slots FROM realtor_availability WHERE realtor_id = ?')
    .bind(realtorId).first<{ slots: string }>()
}

export async function setRealtorAvailability(db: D1Database, realtorId: string, slots: unknown): Promise<void> {
  await db.prepare(
    `INSERT INTO realtor_availability (realtor_id, slots, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(realtor_id) DO UPDATE SET slots = excluded.slots, updated_at = excluded.updated_at`,
  ).bind(realtorId, JSON.stringify(slots), nowIso()).run()
}

export async function createRealtorConsultRequest(
  db: D1Database,
  d: { realtor_id: string; homeowner_id: string; requested_at: string; note?: string | null; interest?: string | null; listing_id?: string | null },
): Promise<string | null> {
  const id = uuid()
  // p362: the duplicate rule lives in the INSERT itself, with exactly the
  // open-request definition findOpenConsultForPair reads, so two requests
  // racing past the route's read can never both land. Null = an open
  // request for this pair already exists.
  const res = await db.prepare(
    `INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, note, interest, listing_id)
     SELECT ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM realtor_consult_requests
       WHERE realtor_id = ? AND homeowner_id = ? AND status = 'pending'
         AND (interest IS NOT NULL OR listing_id IS NOT NULL OR requested_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     )`,
  ).bind(
    id, d.realtor_id, d.homeowner_id, d.requested_at, d.note ?? null, d.interest ?? null, d.listing_id ?? null,
    d.realtor_id, d.homeowner_id,
  ).run()
  return (res.meta?.changes ?? 0) === 1 ? id : null
}

export async function listRealtorConsultRequests(db: D1Database, realtorId: string) {
  const { results } = await db.prepare(
    `SELECT c.*, u.full_name AS homeowner_name,
            CASE WHEN c.status = 'accepted' THEN u.email ELSE NULL END AS homeowner_email,
            u.avatar_key AS homeowner_avatar_key,
            l.title AS listing_title, l.cover_key AS listing_photo_key, l.price_label AS listing_price_label
     FROM realtor_consult_requests c
     JOIN users u ON u.id = c.homeowner_id
     LEFT JOIN realtor_listings l ON l.id = c.listing_id
     WHERE c.realtor_id = ?
     ORDER BY c.requested_at ASC`,
  ).bind(realtorId).all<any>()
  return results ?? []
}

export async function getRealtorConsultRequest(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM realtor_consult_requests WHERE id = ?').bind(id).first<any>()
}

export async function updateRealtorConsultStatus(
  db: D1Database, id: string, realtorId: string, status: string,
): Promise<boolean> {
  if (!['pending', 'accepted', 'declined', 'cancelled'].includes(status)) return false
  const res = await db.prepare(
    `UPDATE realtor_consult_requests SET status = ?, updated_at = ?
     WHERE id = ? AND realtor_id = ? AND status = 'pending'`,
  ).bind(status, nowIso(), id, realtorId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function listHomeownerConsultRequests(db: D1Database, homeownerId: string) {
  const { results } = await db.prepare(
    `SELECT c.*, u.full_name AS realtor_name, rp.headline AS realtor_headline,
            rp.photo_key AS realtor_photo_key, rp.brokerage AS realtor_brokerage, l.title AS listing_title, l.cover_key AS listing_photo_key, l.price_label AS listing_price_label
     FROM realtor_consult_requests c
     JOIN users u ON u.id = c.realtor_id
     LEFT JOIN realtor_profiles rp ON rp.user_id = c.realtor_id
     LEFT JOIN realtor_listings l ON l.id = c.listing_id
     WHERE c.homeowner_id = ?
     ORDER BY c.requested_at DESC`,
  ).bind(homeownerId).all<any>()
  return results ?? []
}

/** An open request = still pending and its time has not passed yet.
 * Requests (interest rows) and showing requests (listing rows) have no
 * appointment time, so a pending one stays open until it is resolved. */
export async function findOpenConsultForPair(db: D1Database, realtorId: string, homeownerId: string) {
  return db.prepare(
    `SELECT * FROM realtor_consult_requests
     WHERE realtor_id = ? AND homeowner_id = ? AND status = 'pending'
       AND (interest IS NOT NULL OR listing_id IS NOT NULL OR requested_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ORDER BY requested_at ASC LIMIT 1`,
  ).bind(realtorId, homeownerId).first<any>()
}

export async function findAcceptedConsultAtTime(
  db: D1Database, realtorId: string, requestedAt: string, excludeId?: string,
) {
  return db.prepare(
    `SELECT * FROM realtor_consult_requests
     WHERE realtor_id = ? AND status = 'accepted' AND requested_at = ? AND id != ?
     LIMIT 1`,
  ).bind(realtorId, requestedAt, excludeId ?? '').first<any>()
}

/** Homeowner cancel: allowed from pending or accepted (the route checks the time). */
export async function cancelRealtorConsultRequest(db: D1Database, id: string, homeownerId: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE realtor_consult_requests SET status = 'cancelled', updated_at = ?
     WHERE id = ? AND homeowner_id = ? AND status IN ('pending', 'accepted')`,
  ).bind(nowIso(), id, homeownerId).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Accepted consults starting within the next 24 hours that were never reminded. */
export async function listConsultsForReminder(db: D1Database) {
  const { results } = await db.prepare(
    `SELECT * FROM realtor_consult_requests
     WHERE status = 'accepted' AND reminder_sent_at IS NULL
       AND requested_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       AND requested_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+24 hours')
     ORDER BY requested_at ASC LIMIT 100`,
  ).all<any>()
  return results ?? []
}

export async function markConsultReminded(db: D1Database, id: string): Promise<void> {
  await db.prepare('UPDATE realtor_consult_requests SET reminder_sent_at = ? WHERE id = ?')
    .bind(nowIso(), id).run()
}

export async function listRealtorDeadlinesForCalendar(db: D1Database, realtorId: string) {
  const { results } = await db.prepare(
    `SELECT d.id, d.kind, d.label, d.due_at, d.is_done, t.property_address, t.id AS transaction_id
     FROM deadlines d
     JOIN transactions t ON t.id = d.transaction_id
     WHERE t.realtor_id = ? AND t.status = 'active' AND d.is_done = 0
     ORDER BY d.due_at ASC
     LIMIT 200`,
  ).bind(realtorId).all<any>()
  return results ?? []
}

// ════════════════════════════════════════════════════════════════════════════
// Messaging & notifications (modules 8, 9)
// ════════════════════════════════════════════════════════════════════════════

// ── Conversations & messages (module 8) ───────────────────────────────────────

function orderPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a]
}

export type ConversationContextError = { error: string; status: 403 | 404 }

/**
 * Client-supplied project/booking ids on a thread must belong to the two
 * participants. A homeowner may attach their own project. The other party may
 * attach that project only when they are the pro on a live quote or booking.
 * A booking id is accepted only when the two participants are its parties.
 */
export async function resolveConversationContext(
  db: D1Database,
  callerId: string,
  otherId: string,
  projectId?: string | null,
  bookingId?: string | null,
): Promise<{ projectId: string | null; bookingId: string | null } | ConversationContextError> {
  let resolvedProject: string | null = null
  let resolvedBooking: string | null = null
  if (bookingId) {
    const booking = await db.prepare(
      'SELECT homeowner_id, pro_id FROM bookings WHERE id = ?',
    ).bind(bookingId).first<{ homeowner_id: string; pro_id: string }>()
    if (!booking) return { error: 'Booking not found', status: 404 }
    const parties = new Set([booking.homeowner_id, booking.pro_id])
    if (!parties.has(callerId) || !parties.has(otherId)) {
      return { error: 'That booking is not between these people.', status: 403 }
    }
    resolvedBooking = bookingId
  }
  if (projectId) {
    const project = await db.prepare(
      'SELECT owner_id FROM projects WHERE id = ?',
    ).bind(projectId).first<{ owner_id: string }>()
    if (!project) return { error: 'Project not found', status: 404 }
    if (project.owner_id === callerId) {
      resolvedProject = projectId
    } else if (project.owner_id === otherId) {
      const linked = await db.prepare(
        `SELECT 1 AS x FROM quotes
         WHERE project_id = ? AND pro_id = ? AND status != 'withdrawn'
         UNION ALL
         SELECT 1 AS x FROM bookings
         WHERE project_id = ? AND pro_id = ? AND homeowner_id = ?
         LIMIT 1`,
      ).bind(projectId, callerId, projectId, callerId, otherId).first<{ x: number }>()
      if (!linked) return { error: 'That project is not shared with you.', status: 403 }
      resolvedProject = projectId
    } else {
      return { error: 'That project is not shared with you.', status: 403 }
    }
  }
  return { projectId: resolvedProject, bookingId: resolvedBooking }
}

/** Project fields on a peer card are visible only when the same relationship holds. */
export async function conversationProjectVisible(
  db: D1Database,
  conv: { participant_a: string; participant_b: string },
  viewerId: string,
  projectId: string,
): Promise<boolean> {
  const otherId = conv.participant_a === viewerId ? conv.participant_b : conv.participant_a
  const project = await db.prepare(
    'SELECT owner_id FROM projects WHERE id = ?',
  ).bind(projectId).first<{ owner_id: string }>()
  if (!project) return false
  if (project.owner_id !== viewerId && project.owner_id !== otherId) return false
  if (project.owner_id === viewerId) return true
  const linked = await db.prepare(
    `SELECT 1 AS x FROM quotes
     WHERE project_id = ? AND pro_id = ? AND status != 'withdrawn'
     UNION ALL
     SELECT 1 AS x FROM bookings
     WHERE project_id = ? AND pro_id = ? AND homeowner_id = ?
     LIMIT 1`,
  ).bind(projectId, viewerId, projectId, viewerId, project.owner_id).first<{ x: number }>()
  return !!linked
}

// One canonical 1:1 thread per participant pair — reuse any existing conversation
// between the two users (regardless of project/booking) so we never create a
// duplicate chat log. Enforced by a UNIQUE(participant_a, participant_b) index.
export async function findOrCreateConversation(
  db: D1Database, userA: string, userB: string, projectId?: string | null, bookingId?: string | null,
): Promise<string> {
  const [pa, pb] = orderPair(userA, userB)
  const existing = await db.prepare(
    `SELECT id, project_id, booking_id FROM conversations
     WHERE participant_a = ? AND participant_b = ? ORDER BY created_at ASC, id ASC LIMIT 1`,
  ).bind(pa, pb).first<{ id: string; project_id: string | null; booking_id: string | null }>()
  if (existing) {
    // Attach accepted quote context to reused pre-booking chats so the in-chat
    // completion controls can find the current active booking.
    if (bookingId) {
      // Step 8 (CC-07): a booking defines the thread's current job. The
      // project context follows the BOOKING — its project, or NULL for a
      // Quick Job — instead of COALESCE keeping the first project ever
      // attached (a finished project from an earlier job with the same
      // person used to haunt the thread and lock scheduling on the new
      // live job). Unknown booking id: keep the old COALESCE behavior.
      const booking = await db.prepare('SELECT project_id FROM bookings WHERE id = ?')
        .bind(bookingId).first<{ project_id: string | null }>()
      if (booking) {
        await db.prepare(
          `UPDATE conversations SET project_id = ?, booking_id = ? WHERE id = ?`,
        ).bind(booking.project_id ?? null, bookingId, existing.id).run()
      } else if (projectId) {
        // Unknown booking id: do NOT store it — a stale non-null
        // booking_id would block active-booking resolution elsewhere.
        // Attach the project context only, as if no booking was passed.
        await db.prepare(
          `UPDATE conversations
           SET project_id = COALESCE(?, project_id)
           WHERE id = ?`,
        ).bind(projectId, existing.id).run()
      }
    } else if (projectId) {
      await db.prepare(
        `UPDATE conversations
         SET project_id = COALESCE(?, project_id)
         WHERE id = ?`,
      ).bind(projectId, existing.id).run()
    }
    return existing.id
  }
  const id = uuid()
  try {
    await db.prepare(
      `INSERT INTO conversations (id, participant_a, participant_b, project_id, booking_id, last_message_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(id, pa, pb, projectId ?? null, bookingId ?? null, nowIso()).run()
    return id
  } catch (e) {
    // Lost a race to another request creating the same pair thread — reuse it.
    const again = await db.prepare(
      'SELECT id FROM conversations WHERE participant_a = ? AND participant_b = ? ORDER BY created_at ASC, id ASC LIMIT 1',
    ).bind(pa, pb).first<{ id: string }>()
    if (again) return again.id
    throw e
  }
}

export async function getConversation(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM conversations WHERE id = ?').bind(id).first<{
    id: string; participant_a: string; participant_b: string
    project_id: string | null; booking_id: string | null; last_message_at: string | null
  }>()
}

export function isConversationParty(conv: { participant_a: string; participant_b: string }, userId: string): boolean {
  return conv.participant_a === userId || conv.participant_b === userId
}

// Threads for a user, with the other party's name + unread count.
// #159: the last message's attachment fields ride along so a
// media-only last message shows its word (Photo / Video / PDF) in
// the app list instead of "No messages yet" — the admin list
// already selects last_attachment the same way.
export async function listConversations(db: D1Database, userId: string, opts: { limit?: number; offset?: number } = {}) {
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 100)))
  const offset = Math.max(0, Math.floor(opts.offset ?? 0))
  const { results } = await db.prepare(
    `SELECT c.id, c.participant_a, c.participant_b, c.project_id,
       COALESCE(
         (SELECT b.id
          FROM bookings b
          WHERE ((b.homeowner_id = c.participant_a AND b.pro_id = c.participant_b)
              OR (b.homeowner_id = c.participant_b AND b.pro_id = c.participant_a))
            AND b.status IN ('confirmed', 'in_progress')
          ORDER BY b.created_at DESC
          LIMIT 1),
         (SELECT b.id
          FROM bookings b
          WHERE b.id = c.booking_id
            AND ((b.homeowner_id = c.participant_a AND b.pro_id = c.participant_b)
              OR (b.homeowner_id = c.participant_b AND b.pro_id = c.participant_a)))
       ) AS booking_id,
       c.last_message_at, c.created_at,
       CASE WHEN c.participant_a = ?1 THEN c.participant_b ELSE c.participant_a END AS other_id,
       (SELECT COALESCE(NULLIF(pp.business_name,''), u.full_name)
          FROM users u LEFT JOIN pro_profiles pp ON pp.user_id = u.id
          WHERE u.id = CASE WHEN c.participant_a = ?1 THEN c.participant_b ELSE c.participant_a END) AS other_name,
       (SELECT COALESCE(NULLIF(pp.logo_key,''), NULLIF(rp.photo_key,''), u.avatar_key)
          FROM users u LEFT JOIN pro_profiles pp ON pp.user_id = u.id
          LEFT JOIN realtor_profiles rp ON rp.user_id = u.id
          WHERE u.id = CASE WHEN c.participant_a = ?1 THEN c.participant_b ELSE c.participant_a END) AS other_avatar,
       (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_body,
       (SELECT attachment_key FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_attachment_key,
       (SELECT attachment_mime FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_attachment_mime,
       (SELECT attachment_name FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_attachment_name,
       (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id != ?1 AND m.read_at IS NULL) AS unread
     FROM conversations c
     WHERE c.participant_a = ?1 OR c.participant_b = ?1
     ORDER BY c.last_message_at DESC NULLS LAST
     LIMIT ? OFFSET ?`,
  ).bind(userId, limit, offset).all<any>()
  return results ?? []
}

// Contact card for the OTHER participant in a conversation (for the messaging
// panel). Caller must already be verified as a party. Returns real identity +
// the linked project, if any.
export async function getConversationPeerCard(
  db: D1Database, conv: { id: string; participant_a: string; participant_b: string; project_id?: string | null; booking_id?: string | null }, userId: string,
) {
  const otherId = conv.participant_a === userId ? conv.participant_b : conv.participant_a
  const user = await db.prepare(
    `SELECT u.id, u.role, u.email, u.phone, u.address, u.created_at, u.full_name,
            COALESCE(NULLIF(pp.business_name, ''), u.full_name) AS display_name,
            COALESCE(NULLIF(pp.logo_key, ''), NULLIF(rp.photo_key, ''), u.avatar_key) AS avatar_key,
            pp.verified_status AS pp_verified_status,
            pp.verified_tier AS pp_verified_tier,
            pp.business_name AS pp_business_name,
            rp.brokerage AS rp_brokerage,
            rp.areas_served AS rp_areas_served,
            (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS projects_count
     FROM users u LEFT JOIN pro_profiles pp ON pp.user_id = u.id
     LEFT JOIN realtor_profiles rp ON rp.user_id = u.id
     WHERE u.id = ?`,
  ).bind(otherId).first<any>()
  if (!user) return null
  // #180: the chat header mark must mean exactly what the public
  // profile badge means — "profile complete", computed live the same
  // way (liveProVerifiedStatus for pros, setup completeness for
  // realtors) — not the stored review status alone.
  if (user.role === 'pro') {
    user.is_verified = liveProVerifiedStatus({
      verified_status: user.pp_verified_status, verified_tier: user.pp_verified_tier,
      full_name: user.full_name, business_name: user.pp_business_name, phone: user.phone,
    }).verified_status === 'approved'
  } else if (user.role === 'realtor') {
    let areas: unknown = []
    try { areas = JSON.parse(user.rp_areas_served ?? '[]') } catch { areas = [] }
    user.is_verified = !!String(user.rp_brokerage ?? '').trim() && validAreas(areas).length > 0
  } else {
    user.is_verified = false
  }
  delete user.pp_verified_status
  delete user.pp_verified_tier
  delete user.pp_business_name
  delete user.rp_brokerage
  delete user.rp_areas_served
  // Enforce the property owner's "Show phone number to pros" privacy toggle: when another
  // party views a property owner's card, hide the phone if they've turned sharing off.
  if (user.role === 'homeowner' && user.phone) {
    const prefs = await getNotificationPreferences(db, otherId)
    const toggles = (prefs && (prefs as any)._settings && (prefs as any)._settings.toggles) || {}
    if (toggles['t_show_phone_number_to_pros'] === false) user.phone = null
  }
  // Cold directory DMs: hide email/phone/address until there is a real job relationship.
  const hasJob = await usersHaveJobRelationship(db, userId, otherId)
  if (!hasJob) {
    user.email = null
    user.phone = null
    user.address = null
  }
  let project = null
  if (conv.project_id && await conversationProjectVisible(db, conv, userId, conv.project_id)) {
    project = await db.prepare(
      `SELECT p.id, p.title, p.category, p.status, p.budget_min_cents, p.budget_max_cents,
              (SELECT COUNT(*) FROM quotes q
                WHERE q.project_id = p.id AND q.status != 'withdrawn') AS quote_count
       FROM projects p WHERE p.id = ?`,
    ).bind(conv.project_id).first<any>()
  }
  let booking: any = null
  const bookingSelect =
    "SELECT b.*, COALESCE(p.title, 'Quick Job') AS title, COALESCE(p.title, 'Quick Job') AS project_title, " +
    "COALESCE(p.category, qj.category) AS category, COALESCE(p.address, qj.address) AS address, " +
    "COALESCE(p.description, qj.description) AS notes, hu.full_name AS homeowner_name, " +
    "COALESCE(NULLIF(pp.business_name, ''), pu.full_name) AS pro_name " +
    "FROM bookings b LEFT JOIN projects p ON p.id = b.project_id " +
    "LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id " +
    "JOIN users hu ON hu.id = b.homeowner_id JOIN users pu ON pu.id = b.pro_id " +
    "LEFT JOIN pro_profiles pp ON pp.user_id = b.pro_id"
  // Step 8 (CC-07): resolve the booking the way the inbox list does —
  // the pair's latest ACTIVE booking first — so the inbox and the
  // thread can never disagree about which job this chat is about. The
  // stored-context booking below still surfaces a finished booking
  // when nothing active exists.
  booking = await db.prepare(
    bookingSelect +
      " WHERE ((b.homeowner_id = ? AND b.pro_id = ?) OR (b.homeowner_id = ? AND b.pro_id = ?)) AND b.status IN ('confirmed', 'in_progress') ORDER BY b.created_at DESC LIMIT 1",
  ).bind(conv.participant_a, conv.participant_b, conv.participant_b, conv.participant_a).first<any>()
  if (!booking && conv.booking_id) {
    booking = await db.prepare(bookingSelect + " WHERE b.id = ?").bind(conv.booking_id).first<any>()
    if (booking && booking.homeowner_id !== userId && booking.pro_id !== userId) booking = null
  }
  if (!booking && conv.project_id) {
    booking = await db.prepare(
      bookingSelect +
        " WHERE b.project_id = ? AND ((b.homeowner_id = ? AND b.pro_id = ?) OR (b.homeowner_id = ? AND b.pro_id = ?)) ORDER BY b.created_at DESC LIMIT 1",
    ).bind(conv.project_id, conv.participant_a, conv.participant_b, conv.participant_b, conv.participant_a).first<any>()
  }
  return { user, project, booking }
}

// Message history for one conversation.
// Default: the LATEST `limit` messages, returned oldest-to-newest so clients
// can render top-to-bottom. (WP-001: this used to return the OLDEST window,
// which hid every newer message once a conversation passed the limit.)
// Pass `before` (a message id) to page to older messages, or `after` to fetch
// only messages newer than one the client already has. `hasMore` says whether
// another page exists in the direction paged. Ordering uses created_at with
// rowid as the tiebreak so same-millisecond messages keep insertion order.
export async function listMessages(
  db: D1Database,
  conversationId: string,
  opts: { limit?: number; before?: string | null; after?: string | null } = {},
) {
  const rawLimit = Number(opts.limit)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 100
  const cursorId = opts.after || opts.before || null
  let cursor: any = null
  if (cursorId) {
    cursor = await db.prepare(
      'SELECT created_at, rowid FROM messages WHERE id = ? AND conversation_id = ?',
    ).bind(cursorId, conversationId).first<any>()
  }
  let sql: string
  const binds: any[] = [conversationId]
  if (opts.after && cursor) {
    sql = `SELECT * FROM messages WHERE conversation_id = ?
           AND (created_at > ? OR (created_at = ? AND rowid > ?))
           ORDER BY created_at ASC, rowid ASC LIMIT ?`
    binds.push(cursor.created_at, cursor.created_at, cursor.rowid, limit + 1)
  } else if (opts.before && cursor) {
    sql = `SELECT * FROM messages WHERE conversation_id = ?
           AND (created_at < ? OR (created_at = ? AND rowid < ?))
           ORDER BY created_at DESC, rowid DESC LIMIT ?`
    binds.push(cursor.created_at, cursor.created_at, cursor.rowid, limit + 1)
  } else {
    sql = `SELECT * FROM messages WHERE conversation_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT ?`
    binds.push(limit + 1)
  }
  const { results } = await db.prepare(sql).bind(...binds).all<any>()
  let rows = results ?? []
  const hasMore = rows.length > limit
  if (hasMore) rows = rows.slice(0, limit)
  // Pages fetched newest-first (default + before) are flipped back to
  // oldest-to-newest for display; `after` pages already arrive ascending.
  if (!(opts.after && cursor)) rows = [...rows].reverse()
  return { messages: rows, hasMore }
}

export async function insertMessage(
  db: D1Database,
  d: { conversation_id: string; sender_id: string; body: string; attachment_key?: string; attachment_mime?: string; attachment_name?: string; client_id?: string | null },
): Promise<string> {
  const id = uuid()
  await db.prepare(
    `INSERT INTO messages (id, conversation_id, sender_id, body, attachment_key, attachment_mime, attachment_name, client_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, d.conversation_id, d.sender_id, d.body, d.attachment_key ?? null,
    d.attachment_mime ?? null, d.attachment_name ?? null, d.client_id ?? null).run()
  await db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').bind(nowIso(), d.conversation_id).run()
  return id
}

export async function markConversationRead(db: D1Database, conversationId: string, userId: string): Promise<void> {
  const at = nowIso()
  await db.batch([
    db.prepare(
      'UPDATE messages SET read_at = ? WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL',
    ).bind(at, conversationId, userId),
    // Reading the thread also clears its bell notifications — otherwise the badge stays inflated.
    // json_extract covers pretty-printed payload; LIKE covers older stringified rows.
    db.prepare(
      `UPDATE notifications SET read_at = ? WHERE user_id = ? AND type = 'message_received'
       AND read_at IS NULL AND (
         json_extract(payload, '$.conversation_id') = ?
         OR payload LIKE ?
       )`,
    ).bind(at, userId, conversationId, `%"conversation_id":"${conversationId}"%`),
  ])
}

export async function countUnreadMessages(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE (c.participant_a = ? OR c.participant_b = ?) AND m.sender_id != ? AND m.read_at IS NULL`,
  ).bind(userId, userId, userId).first<{ n: number }>()
  return row?.n ?? 0
}

// ── Notifications (module 9) ──────────────────────────────────────────────────

// p476: a "Leave a review" reminder is moot once the user has
// reviewed that booking — Gabriel's list kept Aug-Dec reminders
// unread forever because submitting a review never cleared them.
// Hide them in the list and the badge count; the review submit
// also deletes them (deleteReviewRequestNotifications below).
const STALE_REVIEW_REMINDER = `NOT (type = 'review_request' AND EXISTS (
  SELECT 1 FROM reviews r
  WHERE r.author_id = notifications.user_id
    AND r.booking_id = json_extract(notifications.payload, '$.booking_id')
))`

export async function listNotifications(
  db: D1Database, userId: string, limit = 50,
  cursor?: { created_at: string; id: string } | null,
) {
  // Dec 16: stable cursor pages (created_at,id) so unread older than the
  // first page is reachable; the bell count and the list can agree.
  const bounded = Math.min(101, Math.max(1, Math.floor(limit) || 50))
  const { results } = cursor
    ? await db.prepare(
      `SELECT * FROM notifications WHERE user_id = ?
         AND (created_at < ? OR (created_at = ? AND id < ?))
         AND ${STALE_REVIEW_REMINDER}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).bind(userId, cursor.created_at, cursor.created_at, cursor.id, bounded).all<any>()
    : await db.prepare(
      `SELECT * FROM notifications WHERE user_id = ? AND ${STALE_REVIEW_REMINDER} ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).bind(userId, bounded).all<any>()
  return results ?? []
}

/** Bulk clear: only this user's already-read rows. Returns rows deleted. */
export async function deleteReadNotifications(db: D1Database, userId: string): Promise<number> {
  const r = await db.prepare('DELETE FROM notifications WHERE user_id = ? AND read_at IS NOT NULL')
    .bind(userId).run()
  return r.meta?.changes ?? 0
}

/** Bulk delete named rows, scoped to the caller. */
export async function deleteNotificationsByIds(db: D1Database, userId: string, ids: string[]): Promise<number> {
  const clean = [...new Set(ids.map(String).filter(Boolean))].slice(0, 200)
  if (!clean.length) return 0
  const r = await db.prepare(
    `DELETE FROM notifications WHERE user_id = ? AND id IN (${clean.map(() => '?').join(',')})`,
  ).bind(userId, ...clean).run()
  return r.meta?.changes ?? 0
}

export async function countUnreadNotifications(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL AND ${STALE_REVIEW_REMINDER}`,
  ).bind(userId).first<{ n: number }>()
  return row?.n ?? 0
}

// True when a notification of this type already exists for the user with the
// given payload field equal to the value. Used to dedupe repeat events that
// describe the same underlying thing (e.g. Stripe re-sending
// invoice.payment_failed for the same invoice on every retry attempt).
export async function notificationExistsWithPayloadValue(
  db: D1Database, userId: string, type: string, key: string, value: string,
): Promise<boolean> {
  const path = '$.' + key.replace(/[^a-z0-9_]/gi, '')
  const row = await db.prepare(
    `SELECT id FROM notifications WHERE user_id = ? AND type = ? AND json_extract(payload, '${path}') = ? LIMIT 1`,
  ).bind(userId, type, value).first<{ id: string }>()
  return !!row
}

export async function markNotificationRead(db: D1Database, id: string, userId: string): Promise<void> {
  await db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?')
    .bind(nowIso(), id, userId).run()
}

export async function markAllNotificationsRead(db: D1Database, userId: string): Promise<void> {
  await db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
    .bind(nowIso(), userId).run()
}

export async function markNotificationUnread(db: D1Database, id: string, userId: string): Promise<void> {
  await db.prepare('UPDATE notifications SET read_at = NULL WHERE id = ? AND user_id = ?')
    .bind(id, userId).run()
}

// Deletes ONLY the notification row — never the message, booking, project,
// transaction, or any other record the notification points at.
export async function deleteNotification(db: D1Database, id: string, userId: string): Promise<void> {
  await db.prepare('DELETE FROM notifications WHERE id = ? AND user_id = ?')
    .bind(id, userId).run()
}

/** p476: submitting a review retires the reviewer's own "Leave a
 *  review" reminders for that booking. */
export async function deleteReviewRequestNotifications(
  db: D1Database, userId: string, bookingId: string,
): Promise<void> {
  await db.prepare(
    `DELETE FROM notifications WHERE user_id = ? AND type = 'review_request'
     AND json_extract(payload, '$.booking_id') = ?`,
  ).bind(userId, bookingId).run()
}

export async function getNotificationPreferences(db: D1Database, userId: string): Promise<Record<string, any>> {
  const row = await db.prepare('SELECT matrix FROM notification_preferences WHERE user_id = ?')
    .bind(userId).first<{ matrix: string }>()
  if (!row) return {}
  try { return JSON.parse(row.matrix) } catch { return {} }
}

/** #182: deep-merge for preference matrices. Plain-object values
 * merge key by key (recursively); scalars and arrays replace. A save
 * therefore changes only the keys it actually sends — a screen
 * holding a stale copy can no longer erase choices another screen
 * saved in the meantime. */
export function mergePreferenceMatrix(stored: unknown, incoming: unknown): Record<string, any> {
  const isObj = (v: unknown): v is Record<string, any> =>
    !!v && typeof v === 'object' && !Array.isArray(v)
  if (!isObj(incoming)) return isObj(stored) ? { ...stored } : {}
  const out: Record<string, any> = isObj(stored) ? { ...stored } : {}
  for (const [key, value] of Object.entries(incoming)) {
    out[key] = isObj(value) && isObj(out[key]) ? mergePreferenceMatrix(out[key], value) : value
  }
  return out
}

export async function saveNotificationPreferences(db: D1Database, userId: string, matrix: unknown): Promise<void> {
  // #182: patch, not replace — merge the keys sent into the stored
  // matrix instead of overwriting the whole set.
  const merged = mergePreferenceMatrix(await getNotificationPreferences(db, userId), matrix)
  await db.prepare(
    `INSERT INTO notification_preferences (user_id, matrix, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET matrix = excluded.matrix, updated_at = excluded.updated_at`,
  ).bind(userId, JSON.stringify(merged), nowIso()).run()
}

// ════════════════════════════════════════════════════════════════════════════
// Billing & subscriptions (module 10)
// ════════════════════════════════════════════════════════════════════════════

export async function getAppConfig(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind(key).first<{ value: string }>()
  return row?.value ?? null
}
export async function setAppConfig(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare(
    `INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, value, nowIso()).run()
}
export async function deleteAppConfig(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM app_config WHERE key = ?').bind(key).run()
}

export async function getSubscription(db: D1Database, userId: string) {
  return db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').bind(userId).first<any>()
}

/** Extend one subscription only when current_period_end is still the value that was read. */
export async function extendSubscriptionIfUnchanged(
  db: D1Database,
  d: {
    user_id: string
    plan: string
    stripe_customer_id?: string | null
    stripe_subscription_id?: string | null
    status?: string
    current_period_end: string
    expected_period_end: string | null
  },
): Promise<boolean> {
  const res = await db.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       plan = excluded.plan,
       stripe_customer_id = COALESCE(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
       stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
       status = excluded.status,
       current_period_end = excluded.current_period_end,
       cancel_at_period_end = 0,
       source = 'stripe',
       external_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
       pending_plan = NULL,
       pending_plan_effective_at = NULL,
       updated_at = excluded.updated_at
     WHERE ((? IS NULL AND subscriptions.current_period_end IS NULL) OR subscriptions.current_period_end = ?)`,
  ).bind(
    uuid(), d.user_id, d.plan, d.stripe_customer_id ?? null, d.stripe_subscription_id ?? null,
    d.status ?? 'active', d.current_period_end, nowIso(),
    d.expected_period_end, d.expected_period_end,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

export type SubscriptionSnapshot = {
  plan: string
  status: string
  cancel_at_period_end: number
  current_period_end: string | null
}

/**
 * Local subscription transition. Matches the plan, status, cancel flag, and period end
 * read by this request. Zero rows means a newer write won; the caller must not audit.
 * Stripe is not called here. Callers that talk to Stripe do that before this write and
 * must treat a lost update as a local conflict even if Stripe already accepted the call.
 */
export async function applySubscriptionTransitionIfUnchanged(
  db: D1Database,
  userId: string,
  expected: SubscriptionSnapshot,
  next: {
    plan?: string
    status?: string
    cancel_at_period_end?: number
    current_period_end?: string | null
    touch_period_end?: boolean
  },
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE subscriptions SET
       plan = COALESCE(?, plan),
       status = COALESCE(?, status),
       cancel_at_period_end = COALESCE(?, cancel_at_period_end),
       current_period_end = CASE WHEN ? = 1 THEN ? ELSE current_period_end END,
       updated_at = ?
     WHERE user_id = ?
       AND plan = ?
       AND status = ?
       AND cancel_at_period_end = ?
       AND ((? IS NULL AND current_period_end IS NULL) OR current_period_end = ?)`,
  ).bind(
    next.plan ?? null,
    next.status ?? null,
    next.cancel_at_period_end ?? null,
    next.touch_period_end ? 1 : 0,
    next.current_period_end ?? null,
    nowIso(),
    userId,
    expected.plan,
    expected.status,
    expected.cancel_at_period_end ? 1 : 0,
    expected.current_period_end,
    expected.current_period_end,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

/**
 * Stripe's extend response can carry a slightly different period end or status.
 * Apply that only while this request's extend is still the current row.
 * A newer cancel, plan change, or grant must not be overwritten, and this
 * statement does not touch cancel_at_period_end or plan.
 */
export async function syncExtendedSubscriptionIfUnchanged(
  db: D1Database,
  d: {
    user_id: string
    expected_plan: string
    expected_status: string
    expected_period_end: string
    status: string
    current_period_end: string
  },
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE subscriptions SET status = ?, current_period_end = ?, updated_at = ?
     WHERE user_id = ?
       AND plan = ?
       AND status = ?
       AND cancel_at_period_end = 0
       AND current_period_end = ?`,
  ).bind(
    d.status, d.current_period_end, nowIso(),
    d.user_id, d.expected_plan, d.expected_status, d.expected_period_end,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

/**
 * Complimentary grant. A missing row inserts. An existing row updates only when
 * it still matches the snapshot this request read, including its Stripe id.
 * A newer subscription write makes this a no-op.
 */
export async function grantSubscriptionIfUnchanged(
  db: D1Database,
  d: {
    user_id: string
    plan: string
    current_period_end: string
    stripe_subscription_id: string
    stripe_customer_id?: string | null
    expected: SubscriptionSnapshot | null
    expected_stripe_subscription_id: string | null
  },
): Promise<boolean> {
  const expectedExists = d.expected ? 1 : 0
  const res = await db.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, 0, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       plan = excluded.plan,
       stripe_customer_id = COALESCE(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
       stripe_subscription_id = excluded.stripe_subscription_id,
       status = 'active',
       current_period_end = excluded.current_period_end,
       cancel_at_period_end = 0,
       source = 'stripe',
       external_id = excluded.stripe_subscription_id,
       pending_plan = NULL,
       pending_plan_effective_at = NULL,
       updated_at = excluded.updated_at
     WHERE ? = 1
       AND subscriptions.plan = ?
       AND subscriptions.status = ?
       AND subscriptions.cancel_at_period_end = ?
       AND ((? IS NULL AND subscriptions.current_period_end IS NULL) OR subscriptions.current_period_end = ?)
       AND ((? IS NULL AND subscriptions.stripe_subscription_id IS NULL) OR subscriptions.stripe_subscription_id = ?)`,
  ).bind(
    uuid(), d.user_id, d.plan, d.stripe_customer_id ?? null, d.stripe_subscription_id,
    d.current_period_end, nowIso(),
    expectedExists,
    d.expected?.plan ?? '',
    d.expected?.status ?? '',
    d.expected ? (d.expected.cancel_at_period_end ? 1 : 0) : 0,
    d.expected?.current_period_end ?? null,
    d.expected?.current_period_end ?? null,
    d.expected_stripe_subscription_id,
    d.expected_stripe_subscription_id,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Undo a grant that is still exactly the row this request wrote. */
export async function revertSubscriptionGrantIfUnchanged(
  db: D1Database,
  d: {
    user_id: string
    granted_plan: string
    granted_period_end: string
    granted_stripe_subscription_id: string
    previous: (SubscriptionSnapshot & { stripe_subscription_id: string | null }) | null
  },
): Promise<boolean> {
  if (!d.previous) {
    const res = await db.prepare(
      `DELETE FROM subscriptions
       WHERE user_id = ? AND plan = ? AND status = 'active' AND cancel_at_period_end = 0
         AND current_period_end = ? AND stripe_subscription_id = ?`,
    ).bind(d.user_id, d.granted_plan, d.granted_period_end, d.granted_stripe_subscription_id).run()
    return (res.meta?.changes ?? 0) > 0
  }
  const res = await db.prepare(
    `UPDATE subscriptions SET
       plan = ?, status = ?, cancel_at_period_end = ?, current_period_end = ?,
       stripe_subscription_id = ?, updated_at = ?
     WHERE user_id = ? AND plan = ? AND status = 'active' AND cancel_at_period_end = 0
       AND current_period_end = ? AND stripe_subscription_id = ?`,
  ).bind(
    d.previous.plan,
    d.previous.status,
    d.previous.cancel_at_period_end ? 1 : 0,
    d.previous.current_period_end,
    d.previous.stripe_subscription_id,
    nowIso(),
    d.user_id,
    d.granted_plan,
    d.granted_period_end,
    d.granted_stripe_subscription_id,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function upsertSubscription(
  db: D1Database,
  d: { user_id: string; plan: string; stripe_customer_id?: string; stripe_subscription_id?: string; status?: string; current_period_end?: string | null; cancel_at_period_end?: number; clear_stripe_subscription_id?: boolean; source?: string },
): Promise<void> {
  // When cancel_at_period_end is omitted, keep the existing flag (summary/confirm syncs
  // must not wipe a pending cancellation). Explicit 0/1 always wins.
  const touchCancel = d.cancel_at_period_end !== undefined ? 1 : 0
  await db.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       plan = excluded.plan,
       stripe_customer_id = COALESCE(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
       stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
       status = excluded.status,
       current_period_end = COALESCE(excluded.current_period_end, subscriptions.current_period_end),
       cancel_at_period_end = CASE WHEN ? = 1 THEN excluded.cancel_at_period_end ELSE subscriptions.cancel_at_period_end END,
       updated_at = excluded.updated_at`,
  ).bind(uuid(), d.user_id, d.plan, d.stripe_customer_id ?? null, d.stripe_subscription_id ?? null,
    d.status ?? 'incomplete', d.current_period_end ?? null, d.cancel_at_period_end ?? 0, nowIso(),
    touchCancel).run()
  // Dec 16: a claimed fresh Stripe subscribe clears the old cancelled
  // pointer (COALESCE above would keep it and Checkout could never
  // attach), and a rail change stamps the rail that now owns the row.
  if (d.clear_stripe_subscription_id || d.source) {
    await db.prepare(
      `UPDATE subscriptions SET
         stripe_subscription_id = CASE WHEN ? = 1 THEN NULL ELSE stripe_subscription_id END,
         source = COALESCE(?, source),
         external_id = CASE WHEN ? = 1 THEN NULL WHEN ? = 'stripe' THEN stripe_subscription_id ELSE external_id END,
         updated_at = ?
       WHERE user_id = ?`,
    ).bind(d.clear_stripe_subscription_id ? 1 : 0, d.source ?? null, d.clear_stripe_subscription_id ? 1 : 0, d.source ?? null, nowIso(), d.user_id).run()
  }
}

export async function setSubscriptionStatusByStripeId(
  db: D1Database, stripeSubId: string, status: string, periodEnd?: string | null, cancelAtPeriodEnd?: number,
): Promise<void> {
  await db.prepare(
    `UPDATE subscriptions SET status = ?, current_period_end = COALESCE(?, current_period_end),
       cancel_at_period_end = COALESCE(?, cancel_at_period_end), updated_at = ?
     WHERE stripe_subscription_id = ?`,
  ).bind(status, periodEnd ?? null, cancelAtPeriodEnd ?? null, nowIso(), stripeSubId).run()
}

/** Link a Checkout subscription onto the existing customer row. Does not insert a second row. */
export async function attachStripeSubscriptionByCustomer(
  db: D1Database, customerId: string, subscriptionId: string,
): Promise<void> {
  if (!customerId || !subscriptionId) return
  await db.prepare(
    `UPDATE subscriptions
     SET stripe_subscription_id = ?, source = 'stripe', external_id = ?, updated_at = ?
     WHERE stripe_customer_id = ?
       AND (stripe_subscription_id IS NULL OR stripe_subscription_id = '' OR stripe_subscription_id = ?)`,
  ).bind(subscriptionId, subscriptionId, nowIso(), customerId, subscriptionId).run()
}

/** Record a deferred plan switch: the new plan takes effect at the next renewal. */
export async function setPendingPlanChange(
  db: D1Database, userId: string, plan: string, effectiveAt: string | null,
): Promise<void> {
  await db.prepare(
    `UPDATE subscriptions SET pending_plan = ?, pending_plan_effective_at = ?, updated_at = ?
     WHERE user_id = ?`,
  ).bind(plan, effectiveAt, nowIso(), userId).run()
}

export async function clearPendingPlanChange(db: D1Database, userId: string): Promise<void> {
  await db.prepare(
    `UPDATE subscriptions SET pending_plan = NULL, pending_plan_effective_at = NULL, updated_at = ?
     WHERE user_id = ?`,
  ).bind(nowIso(), userId).run()
}

/**
 * Flip plan -> pending_plan once a paid period starts at or after the scheduled
 * moment (the renewal). Called from the Stripe invoice.paid webhook BEFORE the
 * period is recorded, so the ledger and commissions see the new plan.
 */
export async function applyPendingPlanIfDue(
  db: D1Database, stripeSubId: string, periodStartIso: string,
): Promise<{ user_id: string; plan: string } | null> {
  const row = await db.prepare(
    'SELECT user_id, pending_plan, pending_plan_effective_at FROM subscriptions WHERE stripe_subscription_id = ?',
  ).bind(stripeSubId).first<any>()
  if (!row?.pending_plan) return null
  if (row.pending_plan_effective_at && periodStartIso < row.pending_plan_effective_at) return null
  await db.prepare(
    `UPDATE subscriptions SET plan = pending_plan, pending_plan = NULL,
       pending_plan_effective_at = NULL, updated_at = ? WHERE user_id = ?`,
  ).bind(nowIso(), row.user_id).run()
  // #246: the caller tells the member the switch landed, so the flip
  // reports whose plan changed and to what.
  return { user_id: row.user_id, plan: row.pending_plan }
}

export async function setProSignupPaymentRequired(db: D1Database, userId: string): Promise<void> {
  await db.prepare(
    `UPDATE users SET pro_signup_payment_required = 1, updated_at = ?
     WHERE id = ? AND role = 'pro'`,
  ).bind(nowIso(), userId).run()
}

export async function clearProSignupPaymentRequired(db: D1Database, userId: string): Promise<void> {
  await db.prepare(
    `UPDATE users SET pro_signup_payment_required = 0, updated_at = ?
     WHERE id = ? AND pro_signup_payment_required = 1`,
  ).bind(nowIso(), userId).run()
}

/** Idempotent. Only clears after the subscription row is already active or trialing. */
export async function clearProSignupPaymentForStripeSubscription(
  db: D1Database, stripeSubId: string,
): Promise<void> {
  if (!stripeSubId) return
  await db.prepare(
    `UPDATE users SET pro_signup_payment_required = 0, updated_at = ?
     WHERE role = 'pro' AND pro_signup_payment_required = 1
       AND id IN (
         SELECT user_id FROM subscriptions
         WHERE stripe_subscription_id = ? AND status IN ('active', 'trialing')
       )`,
  ).bind(nowIso(), stripeSubId).run()
}

export async function getConnectAccount(db: D1Database, userId: string) {
  return db.prepare('SELECT * FROM connect_accounts WHERE user_id = ?').bind(userId).first<any>()
}

export async function upsertConnectAccount(
  db: D1Database, userId: string, accountId: string, onboarded: boolean,
): Promise<void> {
  const existing = await getConnectAccount(db, userId)
  const accountChanged = !!(existing?.stripe_account_id && existing.stripe_account_id !== accountId)
  // Never keep a stale onboarded_at when swapping accounts or when explicitly not onboarded.
  const onboardedAt = onboarded ? nowIso() : null
  if (!existing) {
    await db.prepare(
      `INSERT INTO connect_accounts (user_id, stripe_account_id, onboarded_at) VALUES (?, ?, ?)`,
    ).bind(userId, accountId, onboardedAt).run()
    return
  }
  if (accountChanged || !onboarded) {
    await db.prepare(
      `UPDATE connect_accounts SET stripe_account_id = ?, onboarded_at = ? WHERE user_id = ?`,
    ).bind(accountId, onboardedAt, userId).run()
    return
  }
  await db.prepare(
    `UPDATE connect_accounts SET stripe_account_id = ?, onboarded_at = COALESCE(?, onboarded_at) WHERE user_id = ?`,
  ).bind(accountId, onboardedAt, userId).run()
}

export async function recordBillingEvent(
  db: D1Database,
  d: { user_id?: string | null; stripe_event_id?: string | null; type: string; amount_cents?: number | null; payload?: string },
): Promise<boolean> {
  try {
    await db.prepare(
      'INSERT INTO billing_events (id, user_id, stripe_event_id, type, amount_cents, payload) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(uuid(), d.user_id ?? null, d.stripe_event_id ?? null, d.type, d.amount_cents ?? null, d.payload ?? null).run()
    return true
  } catch (e: any) {
    if (String(e?.message ?? '').includes('UNIQUE')) return false // already processed
    throw e
  }
}

export async function listBillingEvents(db: D1Database, userId: string, limit = 50) {
  const { results } = await db.prepare(
    'SELECT * FROM billing_events WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
  ).bind(userId, limit).all<any>()
  return results ?? []
}

// ════════════════════════════════════════════════════════════════════════════
// Realtor tools (modules 13, 14)
// ════════════════════════════════════════════════════════════════════════════

// ── Clients (module 13) ───────────────────────────────────────────────────────

export async function listClients(db: D1Database, realtorId: string) {
  const { results } = await db.prepare('SELECT * FROM clients WHERE realtor_id = ? ORDER BY created_at DESC')
    .bind(realtorId).all<any>()
  return results ?? []
}

export async function createClient(
  db: D1Database, d: { realtor_id: string; name: string; email?: string; phone?: string; address?: string; notes?: string },
): Promise<string> {
  const id = uuid()
  await db.prepare(
    'INSERT INTO clients (id, realtor_id, name, email, phone, address, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, d.realtor_id, d.name, d.email ?? null, d.phone ?? null, d.address ?? null, d.notes ?? null).run()
  return id
}

export async function getClient(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM clients WHERE id = ?').bind(id).first<any>()
}

export async function updateClient(db: D1Database, id: string, fields: Record<string, unknown>): Promise<void> {
  const allowed = ['name', 'email', 'phone', 'address', 'notes']
  const sets: string[] = []; const args: unknown[] = []
  for (const k of allowed) { if (fields[k] === undefined) continue; sets.push(`${k} = ?`); args.push(fields[k]) }
  if (!sets.length) return
  sets.push('updated_at = ?'); args.push(nowIso(), id)
  await db.prepare(`UPDATE clients SET ${sets.join(', ')} WHERE id = ?`).bind(...args).run()
}

// ── Transactions & sub-resources (module 14) ──────────────────────────────────

export async function listTransactions(db: D1Database, realtorId: string) {
  // Additive list fields (p258): checklist counts and the next open
  // deadline ride the list itself, so the app no longer fetches one full
  // workspace per card. Same rows, same order, same owner scope; older
  // clients simply ignore the extra fields.
  const { results } = await db.prepare(
    `SELECT t.*, c.name AS client_name,
       (SELECT COUNT(*) FROM checklist_items ci WHERE ci.transaction_id = t.id AND ci.is_complete) AS checklist_done,
       (SELECT COUNT(*) FROM checklist_items ci WHERE ci.transaction_id = t.id) AS checklist_total,
       (SELECT d.kind FROM deadlines d WHERE d.transaction_id = t.id AND COALESCE(d.is_done, 0) = 0 ORDER BY d.due_at LIMIT 1) AS next_deadline_kind,
       (SELECT d.label FROM deadlines d WHERE d.transaction_id = t.id AND COALESCE(d.is_done, 0) = 0 ORDER BY d.due_at LIMIT 1) AS next_deadline_label,
       (SELECT d.due_at FROM deadlines d WHERE d.transaction_id = t.id AND COALESCE(d.is_done, 0) = 0 ORDER BY d.due_at LIMIT 1) AS next_deadline_due_at
     FROM transactions t
     LEFT JOIN clients c ON c.id = t.client_id
     WHERE t.realtor_id = ? ORDER BY t.created_at DESC`,
  ).bind(realtorId).all<any>()
  return results ?? []
}

export async function getTransaction(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM transactions WHERE id = ?').bind(id).first<any>()
}

export async function createTransaction(
  db: D1Database,
  d: {
    realtor_id: string; client_id?: string; property_address: string; side?: string
    title?: string; sale_price_cents?: number; listing_id?: string
  },
): Promise<string> {
  const id = uuid()
  await db.prepare(
    'INSERT INTO transactions (id, realtor_id, client_id, property_address, side, title, sale_price_cents, listing_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(
    id, d.realtor_id, d.client_id ?? null, d.property_address, d.side ?? null,
    d.title ?? null, d.sale_price_cents ?? null, d.listing_id ?? null,
  ).run()
  return id
}

export async function getChecklist(db: D1Database, txId: string) {
  const { results } = await db.prepare('SELECT * FROM checklist_items WHERE transaction_id = ? ORDER BY sort, created_at')
    .bind(txId).all<any>()
  return results ?? []
}

export async function addChecklistItem(
  db: D1Database, txId: string, label: string, assignee?: string, kind?: string,
): Promise<string> {
  const id = uuid()
  // p455 (audit 192): append at the END. sort was never set, so a
  // hand-added item took the default and jumped to the top of a list
  // that is read ORDER BY sort, created_at.
  await db.prepare(
    `INSERT INTO checklist_items (id, transaction_id, label, assignee, kind, sort)
     SELECT ?, ?, ?, ?, ?, COALESCE((SELECT MAX(sort) FROM checklist_items WHERE transaction_id = ?), -1) + 1`,
  ).bind(id, txId, label, assignee ?? null, kind ?? null, txId).run()
  return id
}

// Starter checklists offered when a transaction is created (and to existing
// transactions on request). Suggestions only — the realtor edits freely.
// Items with a `kind` link to the matching deadline: finishing one finishes
// the other, so nobody marks the same step twice.
export const TX_CHECKLIST_TEMPLATES: Record<string, { label: string; assignee?: string; kind?: string }[]> = {
  buyer: [
    { label: 'Obtain mortgage pre-approval', assignee: 'client' },
    { label: 'Submit offer', assignee: 'realtor' },
    { label: 'Sign purchase agreement', assignee: 'realtor' },
    { label: 'Complete home inspection', assignee: 'realtor', kind: 'inspection' },
    { label: 'Complete appraisal', assignee: 'realtor', kind: 'appraisal' },
    { label: 'Confirm financing', assignee: 'client', kind: 'financing' },
    { label: 'Complete final walkthrough', assignee: 'realtor' },
    { label: 'Closing day', assignee: 'realtor', kind: 'closing' },
  ],
  seller: [
    { label: 'Prepare property for sale', assignee: 'realtor' },
    { label: 'List property', assignee: 'realtor' },
    { label: 'Review offers', assignee: 'realtor' },
    { label: 'Sign purchase agreement', assignee: 'realtor' },
    { label: 'Address inspection requirements', assignee: 'realtor', kind: 'inspection' },
    { label: 'Prepare closing documents', assignee: 'realtor' },
    { label: 'Closing day', assignee: 'realtor', kind: 'closing' },
  ],
}

export function checklistTemplateItems(template: string): { label: string; assignee?: string; kind?: string }[] {
  if (template === 'buyer' || template === 'seller') return TX_CHECKLIST_TEMPLATES[template]
  if (template === 'both') {
    const seen = new Set<string>()
    const merged: { label: string; assignee?: string; kind?: string }[] = []
    for (const item of [...TX_CHECKLIST_TEMPLATES.seller, ...TX_CHECKLIST_TEMPLATES.buyer]) {
      const key = item.label.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
    return merged
  }
  return []
}

// Adds any template items the transaction does not already have (matched by
// label, case-insensitive). Existing items — including the realtor's own
// customized ones — are never touched or duplicated. Returns how many added.
export async function seedChecklistTemplate(db: D1Database, txId: string, template: string): Promise<number> {
  const items = checklistTemplateItems(template)
  if (!items.length) return 0
  const existing = await getChecklist(db, txId)
  const have = new Set(existing.map((i: any) => String(i.label ?? '').trim().toLowerCase()))
  let sort = existing.length
  let added = 0
  for (const item of items) {
    if (have.has(item.label.toLowerCase())) continue
    await db.prepare('INSERT INTO checklist_items (id, transaction_id, label, assignee, kind, sort) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(uuid(), txId, item.label, item.assignee ?? null, item.kind ?? null, sort).run()
    sort += 1
    added += 1
  }
  return added
}

export async function setChecklistOrder(db: D1Database, txId: string, ids: string[]): Promise<void> {
  if (!ids.length) return
  await db.batch(
    ids.map((id, i) => db.prepare('UPDATE checklist_items SET sort = ? WHERE id = ? AND transaction_id = ?')
      .bind(i, id, txId)),
  )
}

export async function setChecklistItemDone(db: D1Database, id: string, done: boolean): Promise<void> {
  await db.prepare('UPDATE checklist_items SET is_complete = ? WHERE id = ?').bind(done ? 1 : 0, id).run()
}

export async function setChecklistItemDoneForRealtor(
  db: D1Database, id: string, done: boolean, realtorId: string,
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE checklist_items
     SET is_complete = ?
     WHERE id = ?
       AND transaction_id IN (SELECT id FROM transactions WHERE realtor_id = ?)`,
  ).bind(done ? 1 : 0, id, realtorId).run()
  const ok = (res.meta?.changes ?? 0) > 0
  if (ok) {
    // Same two-way link as setDeadlineDone (#206).
    const item = await db.prepare('SELECT transaction_id, kind FROM checklist_items WHERE id = ?')
      .bind(id).first<any>()
    if (item?.kind) {
      await db.prepare('UPDATE deadlines SET is_done = ? WHERE transaction_id = ? AND kind = ? AND is_done = ?')
        .bind(done ? 1 : 0, item.transaction_id, item.kind, done ? 0 : 1).run()
    }
  }
  return ok
}

export async function getDeadlines(db: D1Database, txId: string) {
  const { results } = await db.prepare('SELECT * FROM deadlines WHERE transaction_id = ? ORDER BY due_at')
    .bind(txId).all<any>()
  return results ?? []
}

export async function addDeadline(
  db: D1Database, txId: string, kind: string, dueAt: string, label?: string,
): Promise<string> {
  const id = uuid()
  await db.prepare('INSERT INTO deadlines (id, transaction_id, kind, label, due_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, txId, kind, label ?? null, dueAt).run()
  return id
}

export async function getInspectionItems(db: D1Database, txId: string) {
  const { results } = await db.prepare('SELECT * FROM inspection_items WHERE transaction_id = ? ORDER BY created_at')
    .bind(txId).all<any>()
  return results ?? []
}

export async function addInspectionItem(
  db: D1Database, txId: string, finding: string, severity?: string,
): Promise<string> {
  const id = uuid()
  await db.prepare('INSERT INTO inspection_items (id, transaction_id, finding, severity) VALUES (?, ?, ?, ?)')
    .bind(id, txId, finding, severity ?? null).run()
  return id
}

export async function linkInspectionToProject(db: D1Database, itemId: string, projectId: string): Promise<void> {
  await db.prepare("UPDATE inspection_items SET converted_project_id = ?, status = 'routed' WHERE id = ?")
    .bind(projectId, itemId).run()
}

export async function updateInspectionItem(
  db: D1Database, itemId: string, txId: string,
  fields: { finding?: string; severity?: string | null; status?: string },
): Promise<boolean> {
  const sets: string[] = []; const args: unknown[] = []
  if (fields.finding !== undefined) { sets.push('finding = ?'); args.push(fields.finding) }
  if (fields.severity !== undefined) { sets.push('severity = ?'); args.push(fields.severity) }
  if (fields.status !== undefined) { sets.push('status = ?'); args.push(fields.status) }
  if (!sets.length) return true
  args.push(itemId, txId)
  const res = await db.prepare(
    `UPDATE inspection_items SET ${sets.join(', ')} WHERE id = ? AND transaction_id = ?`,
  ).bind(...args).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function deleteInspectionItem(db: D1Database, itemId: string, txId: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM inspection_items WHERE id = ? AND transaction_id = ?')
    .bind(itemId, txId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function createPortalToken(db: D1Database, txId: string, tokenHash: string): Promise<void> {
  await db.prepare('INSERT INTO portal_tokens (id, transaction_id, token_hash) VALUES (?, ?, ?)')
    .bind(uuid(), txId, tokenHash).run()
}

export async function replacePortalToken(db: D1Database, txId: string, tokenHash: string, tokenCiphertext: string | null = null): Promise<string> {
  const expires = new Date(Date.now() + 365 * 86400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
  await db.batch([
    db.prepare('DELETE FROM portal_tokens WHERE transaction_id = ?').bind(txId),
    db.prepare('INSERT INTO portal_tokens (id, transaction_id, token_hash, expires_at, token_ciphertext) VALUES (?, ?, ?, ?, ?)')
      .bind(uuid(), txId, tokenHash, expires, tokenCiphertext),
  ])
  return expires
}

/** p362: mint a Client Progress link only while none is active, in one
 * write. Two first shares racing each other can no longer replace one
 * another and hand out a dead link: the loser inserts nothing (null)
 * and re-reads the winner. Explicit replacement and revocation keep
 * their existing paths above. */
export async function insertPortalTokenIfNoActive(
  db: D1Database, txId: string, tokenHash: string, tokenCiphertext: string | null = null,
): Promise<string | null> {
  const expires = new Date(Date.now() + 365 * 86400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
  const res = await db.prepare(
    `INSERT INTO portal_tokens (id, transaction_id, token_hash, expires_at, token_ciphertext)
     SELECT ?, ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM portal_tokens WHERE transaction_id = ? AND expires_at > ?
     )`,
  ).bind(uuid(), txId, tokenHash, expires, tokenCiphertext, txId, nowIso()).run()
  return (res.meta?.changes ?? 0) === 1 ? expires : null
}

export async function getActivePortalToken(db: D1Database, txId: string) {
  return db.prepare(
    'SELECT token_ciphertext, expires_at FROM portal_tokens WHERE transaction_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1',
  ).bind(txId, nowIso()).first<{ token_ciphertext: string | null; expires_at: string }>()
}

export async function revokePortalTokensForTransaction(db: D1Database, txId: string): Promise<void> {
  await db.prepare('DELETE FROM portal_tokens WHERE transaction_id = ?').bind(txId).run()
}

/**
 * #187: the Client Progress access window — while the deal is active,
 * and for 30 days after it closes or is cancelled. This is the same
 * rule getTransactionByPortalToken enforces at the public door; the
 * mint path and the preview must agree with it, or a realtor can be
 * handed a brand-new link that is already dead.
 */
export function portalAccessEnded(tx: { status?: string | null; status_changed_at?: string | null; updated_at?: string | null }): boolean {
  if (!tx || tx.status === 'active') return false
  const changed = tx.status_changed_at || tx.updated_at || ''
  return changed <= new Date(Date.now() - 30 * 86400_000).toISOString()
}

export async function getTransactionByPortalToken(db: D1Database, tokenHash: string) {
  const now = nowIso()
  // NULL expires_at (pre-0025 legacy tokens) counts as EXPIRED — a share link must
  // never live forever; the realtor can regenerate one in a click.
  // Access runs while the transaction is active; once it closes or is
  // cancelled, the link keeps working for 30 more days, then ends. The
  // realtor can revoke or replace the link at any time.
  const closedCutoff = new Date(Date.now() - 30 * 86400_000).toISOString()
  return db.prepare(
    `SELECT t.* FROM portal_tokens pt
     JOIN transactions t ON t.id = pt.transaction_id
     WHERE pt.token_hash = ? AND pt.expires_at > ?
       AND (t.status = 'active' OR COALESCE(t.status_changed_at, t.updated_at) > ?)`,
  ).bind(tokenHash, now, closedCutoff).first<any>()
}

/** Insights dedupe rows only matter for their day; daily totals stay. */
export async function pruneInsightsDedupe(db: D1Database): Promise<void> {
  const cutoff = new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10)
  await db.batch([
    db.prepare('DELETE FROM profile_view_dedupe WHERE day < ?').bind(cutoff),
    db.prepare('DELETE FROM phone_tap_dedupe WHERE day < ?').bind(cutoff),
    db.prepare('DELETE FROM portal_view_dedupe WHERE day < ?').bind(cutoff),
  ])
}

export async function deleteExpiredPortalTokens(db: D1Database): Promise<number> {
  const now = nowIso()
  const r = await db.prepare('DELETE FROM portal_tokens WHERE expires_at IS NOT NULL AND expires_at <= ?')
    .bind(now).run()
  return r.meta.changes ?? 0
}

// Cron: multi-tier deadline reminders (7d, 3d, 1d, day-of).
const REMINDER_TIERS = [
  { stage: 1, ms: 7 * 86400_000, label: '7 days' },
  { stage: 2, ms: 3 * 86400_000, label: '3 days' },
  { stage: 3, ms: 1 * 86400_000, label: '1 day' },
  { stage: 4, ms: 0, label: 'today' },
]

/** Date-only deadlines are calendar dates, not UTC instants: compare
 *  against today in America/New_York so "today" never fires the prior
 *  US evening. Returns days until due, or null for timed values. */
export function dateOnlyDaysUntil(dueAt: string, now = new Date()): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dueAt || '').trim())) return null
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
  const a = Date.parse(today + 'T00:00:00.000Z')
  const b = Date.parse(String(dueAt).trim() + 'T00:00:00.000Z')
  return Number.isNaN(a) || Number.isNaN(b) ? null : Math.round((b - a) / 86400_000)
}

/** #256: rows read per hourly run. The scan only needs deadlines inside the
 *  widest reminder tier (7 days, plus a 2-day margin for date-only values),
 *  most urgent first, so overdue and near deadlines can never be crowded out. */
export const DEADLINE_SCAN_LIMIT = 500

export async function listDeadlinesForReminder(db: D1Database) {
  const now = Date.now()
  const horizon = new Date(now + 9 * 86400_000).toISOString()
  const { results } = await db.prepare(
    `SELECT d.*, t.realtor_id, t.property_address FROM deadlines d
     JOIN transactions t ON t.id = d.transaction_id
     WHERE d.is_done = 0 AND d.reminder_stage < 4 AND t.status = 'active'
       AND d.due_at <= ?
     ORDER BY d.due_at ASC
     LIMIT ?`,
  ).bind(horizon, DEADLINE_SCAN_LIMIT).all<any>()
  const due: any[] = []
  for (const d of results ?? []) {
    const days = dateOnlyDaysUntil(d.due_at, new Date(now))
    // Date-only: noon-ish on the due calendar day relative to now, so the
    // tier math below reads whole days; timed values keep their instant.
    const dueMs = days !== null ? now + days * 86400_000 : new Date(d.due_at).getTime()
    if (Number.isNaN(dueMs)) continue
    // Pick the MOST URGENT tier that matches the time remaining (scan from "today" back
    // to "7 days"). Marking that stage skips the earlier tiers, so a deadline added late
    // gets one correctly-labelled reminder instead of walking through all four.
    for (let i = REMINDER_TIERS.length - 1; i >= 0; i--) {
      const tier = REMINDER_TIERS[i]
      if ((d.reminder_stage ?? 0) >= tier.stage) break // already reminded at this urgency or later
      if (dueMs <= now + tier.ms) {
        due.push({ ...d, reminder_tier: tier.stage, reminder_label: tier.label })
        break
      }
    }
    if (due.length >= 100) break
  }
  return due
}

/** #256: a conditional claim. Only the run that moves the stage forward
 *  gets true; an overlapping run that read the same row gets false and
 *  must not send. */
export async function markDeadlineReminderStage(db: D1Database, id: string, stage: number): Promise<boolean> {
  const r = await db.prepare(
    'UPDATE deadlines SET reminder_stage = ?, reminded_at = ? WHERE id = ? AND reminder_stage < ?',
  ).bind(stage, nowIso(), id, stage).run()
  return (r.meta?.changes ?? 0) === 1
}

/** @deprecated use listDeadlinesForReminder */
export async function listDueDeadlines(db: D1Database) {
  return listDeadlinesForReminder(db)
}

/** @deprecated use markDeadlineReminderStage */
export async function markDeadlineReminded(db: D1Database, id: string): Promise<void> {
  const row = await db.prepare('SELECT reminder_stage FROM deadlines WHERE id = ?').bind(id).first<{ reminder_stage: number }>()
  await markDeadlineReminderStage(db, id, Math.min(4, (row?.reminder_stage ?? 0) + 1))
}

// ════════════════════════════════════════════════════════════════════════════
// Admin console & moderation (module 15)
// ════════════════════════════════════════════════════════════════════════════

async function scalar(db: D1Database, sql: string, ...args: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...args).first<{ n: number }>()
  return row?.n ?? 0
}

// Admin-3fixes (Dec 22, 2026): revenue counts each real payment ONCE.
// billing_events logs one invoice under many event types (invoice.paid,
// invoice.payment_succeeded, invoice_payment.paid, invoice.updated,
// ...), so summing every row counted payments 2-3 times (all-time
// showed $1,547.12 for $538.68 of real payments). Only invoice.paid
// carries a payment, and even it can repeat for one invoice (a Stripe
// webhook row plus a 'history:' backfill row for the same invoice --
// production had exactly one such pair, $9.99 counted twice), so the
// sum dedupes by invoice id across both payload shapes (full Stripe
// event: $.data.object.id; flat row: $.id; backfill: the invoice id
// rides in the stripe_event_id after 'history:stripe:').
export const PAID_INVOICE_KEY_SQL =
  "COALESCE(json_extract(payload, '$.data.object.id'), json_extract(payload, '$.id'), " +
  "CASE WHEN stripe_event_id LIKE 'history:stripe:%' THEN substr(stripe_event_id, 16) END, stripe_event_id)"
const REVENUE_SELECT_SQL =
  "SELECT COALESCE(SUM(amt), 0) n FROM (SELECT MAX(amount_cents) amt FROM billing_events WHERE type = 'invoice.paid'"
const REVENUE_GROUP_SQL = ` GROUP BY ${PAID_INVOICE_KEY_SQL})`
export const REVENUE_SQL = REVENUE_SELECT_SQL + REVENUE_GROUP_SQL

export async function adminOverview(db: D1Database) {
  const [homeowners, pros, realtors, representatives, admins, openProjects, quickJobs, bookings, activeSubs] = await Promise.all([
    scalar(db, "SELECT COUNT(*) n FROM users WHERE role='homeowner' AND deleted_at IS NULL"),
    scalar(db, "SELECT COUNT(*) n FROM users WHERE role='pro' AND deleted_at IS NULL"),
    scalar(db, "SELECT COUNT(*) n FROM users WHERE role='realtor' AND deleted_at IS NULL"),
    scalar(db, "SELECT COUNT(*) n FROM users WHERE role='representative' AND deleted_at IS NULL"),
    scalar(db, "SELECT COUNT(*) n FROM users WHERE role='admin' AND deleted_at IS NULL"),
    scalar(db, "SELECT COUNT(*) n FROM projects WHERE status IN ('open','quoted','booked','in_progress')"),
    scalar(db, "SELECT COUNT(*) n FROM quick_jobs WHERE status='open'"),
    scalar(db, "SELECT COUNT(*) n FROM bookings WHERE status IN ('confirmed','in_progress')"),
    scalar(db, "SELECT COUNT(*) n FROM subscriptions WHERE " + CURRENT_SUB_SQL),
  ])
  const revenueRow = await db.prepare(REVENUE_SQL).first<{ n: number }>()
  const openReports = await scalar(db, "SELECT COUNT(*) n FROM reports WHERE status='open'")
  const pendingCharities = await scalar(db, "SELECT COUNT(*) n FROM charities WHERE status='pending'")
  const pendingVerifications = await scalar(db, "SELECT COUNT(*) n FROM pro_verifications WHERE status='pending'")
  const [marketplace, ops] = await Promise.all([
    adminMarketplaceHealth(db),
    adminOpsSnapshot(db),
  ])
  return {
    users: { homeowners, pros, realtors, representatives, admins, total: homeowners + pros + realtors + representatives + admins },
    active_projects: openProjects, quick_jobs: quickJobs, bookings, active_subscriptions: activeSubs,
    revenue_cents: revenueRow?.n ?? 0, open_reports: openReports, pending_charities: pendingCharities,
    pending_verifications: pendingVerifications,
    marketplace,
    ops,
  }
}

async function countBy(db: D1Database, sql: string): Promise<Record<string, number>> {
  const { results } = await db.prepare(sql).all<{ k: string; n: number }>()
  const out: Record<string, number> = {}
  for (const row of results ?? []) out[String(row.k || 'unknown')] = Number(row.n) || 0
  return out
}

/** Current-state aggregates for the admin command center. Read-only. */
export async function adminOpsSnapshot(db: D1Database) {
  const [
    roles,
    projects,
    quickJobs,
    bookings,
    reportStatus,
    reportResolution,
    verifications,
    subscriptions,
    listings,
    consults,
    transactions,
    reps,
    repsLive,
    subsCurrent,
    payouts,
    clients,
    referrals,
    converted,
    commissions,
    activitySignups,
    activityProjects,
    activityQuotes,
    activityBookings,
    activityReports,
    activityVerify,
    activityReferrals,
    activityCommissions,
    activitySubs,
  ] = await Promise.all([
    countBy(db, `SELECT role AS k, COUNT(*) AS n FROM users WHERE deleted_at IS NULL GROUP BY role`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM projects GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM quick_jobs GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM bookings GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM reports GROUP BY status`),
    countBy(db, `SELECT COALESCE(resolution, 'none') AS k, COUNT(*) AS n FROM reports WHERE status = 'resolved' GROUP BY resolution`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM pro_verifications GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM subscriptions GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM realtor_listings GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM realtor_consult_requests GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM transactions GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM representatives GROUP BY status`),
    // Admin-cleanup (Dec 22, 2026): affiliate totals must match the
    // Affiliates list, which joins representatives to LIVE users. The raw
    // table count included reps whose user account was deleted (18 vs 17).
    countBy(db, `SELECT r.status AS k, COUNT(*) AS n FROM representatives r JOIN users u ON u.id = r.user_id WHERE u.deleted_at IS NULL GROUP BY r.status`),
    // Current-subscription counts (same CURRENT_SUB_SQL definition as
    // Overview/MRR) split by status, so the Subscriptions bars agree.
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM subscriptions WHERE ${CURRENT_SUB_SQL} GROUP BY status`),
    countBy(db, `SELECT status AS k, COUNT(*) AS n FROM representative_payouts GROUP BY status`),
    scalar(db, `SELECT COUNT(*) n FROM clients`),
    scalar(db, `SELECT COUNT(*) n FROM representative_referrals`),
    scalar(db,
      `SELECT COUNT(*) n FROM representative_referrals rr
       JOIN subscriptions s ON s.user_id = rr.referred_user_id
       WHERE s.status IN ('active', 'trialing')`),
    db.prepare(
      `SELECT status, amount_cents, release_at, payment_at, created_at, hold_days, billing_period_start
       FROM representative_commissions`,
    ).all<{
      status: string
      amount_cents: number
      release_at: string | null
      payment_at: string | null
      created_at: string | null
      hold_days: number | null
      billing_period_start: string | null
    }>(),
    db.prepare(
      `SELECT 'signup' AS kind,
              CASE WHEN TRIM(COALESCE(full_name, '')) != '' THEN full_name ELSE role END AS label,
              role AS detail, created_at AS at
       FROM users WHERE deleted_at IS NULL AND role != 'admin'
       ORDER BY created_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'project' AS kind, COALESCE(NULLIF(TRIM(title), ''), 'Project') AS label,
              status AS detail, created_at AS at
       FROM projects ORDER BY created_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'quote' AS kind, status AS label, status AS detail, created_at AS at
       FROM quotes ORDER BY created_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'booking' AS kind, status AS label, status AS detail, created_at AS at
       FROM bookings ORDER BY created_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'report' AS kind, status AS label, COALESCE(reason, '') AS detail, created_at AS at
       FROM reports ORDER BY created_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'verification' AS kind, status AS label, status AS detail, submitted_at AS at
       FROM pro_verifications ORDER BY submitted_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'referral' AS kind, referred_role AS label, 'referral' AS detail, created_at AS at
       FROM representative_referrals ORDER BY created_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'commission' AS kind, status AS label, status AS detail, created_at AS at
       FROM representative_commissions ORDER BY created_at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
    db.prepare(
      `SELECT 'subscription' AS kind, status AS label, COALESCE(plan, '') AS detail,
              COALESCE(updated_at, created_at) AS at
       FROM subscriptions ORDER BY at DESC LIMIT 8`,
    ).all<{ kind: string; label: string; detail: string; at: string }>(),
  ])

  const activity = [
    ...(activitySignups.results ?? []),
    ...(activityProjects.results ?? []),
    ...(activityQuotes.results ?? []),
    ...(activityBookings.results ?? []),
    ...(activityReports.results ?? []),
    ...(activityVerify.results ?? []),
    ...(activityReferrals.results ?? []),
    ...(activityCommissions.results ?? []),
    ...(activitySubs.results ?? []),
  ].sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 24)

  const wallet = walletBalances(commissions.results ?? [], Date.now())
  // Raw status counts stay for history statuses (canceled, incomplete...),
  // but active/trialing show only current subscriptions (see CURRENT_SUB_SQL).
  const subscriptionsOut = {
    ...subscriptions,
    active: subsCurrent.active ?? 0,
    trialing: subsCurrent.trialing ?? 0,
  }
  return {
    roles,
    projects,
    quick_jobs: quickJobs,
    bookings,
    reports: { by_status: reportStatus, by_resolution: reportResolution },
    verifications,
    subscriptions: subscriptionsOut,
    realtors: {
      listings,
      consults,
      clients,
      transactions,
    },
    affiliates: {
      total: Object.values(repsLive).reduce((s, n) => s + n, 0),
      active: repsLive.active ?? 0,
      disabled: repsLive.disabled ?? 0,
      referrals,
      converted_referrals: converted,
      ...wallet,
      payouts_pending: (payouts.pending ?? 0) + (payouts.processing ?? 0),
      payouts_failed: payouts.failed ?? 0,
      payouts_paid: payouts.paid ?? 0,
    },
    activity,
  }
}

/** Growth / liquidity metrics for Admin overview (7-day window where noted). */
export async function adminMarketplaceHealth(db: D1Database) {
  const since7d = new Date(Date.now() - 7 * 86400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
  const [
    live_pros,
    verified_pros,
    subscribed_pros,
    matchable_pros,
    projects_7d,
    fanouts_7d,
    quotes_7d,
    bookings_7d,
    fanout_responses_7d,
    stale_no_quote,
  ] = await Promise.all([
    scalar(db,
      `SELECT COUNT(*) n FROM users u JOIN pro_profiles pp ON pp.user_id = u.id
       WHERE u.role='pro' AND u.status='active' AND u.deleted_at IS NULL AND pp.visibility='live'`),
    scalar(db,
      `SELECT COUNT(*) n FROM users u JOIN pro_profiles pp ON pp.user_id = u.id
       WHERE u.role='pro' AND u.status='active' AND u.deleted_at IS NULL AND pp.verified_status='approved'`),
    scalar(db,
      `SELECT COUNT(*) n FROM subscriptions s JOIN users u ON u.id = s.user_id
       WHERE u.role='pro' AND u.deleted_at IS NULL AND s.status IN ('active','trialing')`),
    scalar(db,
      `SELECT COUNT(*) n FROM users u
       JOIN pro_profiles pp ON pp.user_id = u.id
       WHERE u.role='pro' AND u.status='active' AND u.deleted_at IS NULL
         AND pp.visibility='live'
         AND u.lat IS NOT NULL AND u.lng IS NOT NULL
         AND LENGTH(TRIM(COALESCE(pp.categories,'[]'))) > 2`),
    scalar(db, `SELECT COUNT(*) n FROM projects WHERE created_at >= ?`, since7d),
    scalar(db, `SELECT COUNT(*) n FROM project_fanout WHERE notified_at >= ?`, since7d),
    scalar(db, `SELECT COUNT(*) n FROM quotes WHERE created_at >= ?`, since7d),
    scalar(db,
      `SELECT COUNT(*) n FROM bookings WHERE created_at >= ? AND status NOT IN ('cancelled')`, since7d),
    scalar(db,
      `SELECT COUNT(*) n FROM project_fanout pf
       JOIN quotes q ON q.project_id = pf.project_id AND q.pro_id = pf.pro_id
       WHERE pf.notified_at >= ?`, since7d),
    scalar(db,
      `SELECT COUNT(*) n FROM projects p
       WHERE p.status IN ('open','quoted')
         AND p.created_at <= datetime('now', '-1 day')
         AND NOT EXISTS (
           SELECT 1 FROM quotes q WHERE q.project_id = p.id AND q.status IN ('sent','accepted')
         )`),
  ])

  const avgTtfq = await db.prepare(
    `SELECT AVG((julianday(fq.first_at) - julianday(p.created_at)) * 24.0) AS hours
     FROM projects p
     JOIN (
       SELECT project_id, MIN(created_at) AS first_at FROM quotes GROUP BY project_id
     ) fq ON fq.project_id = p.id
     WHERE p.created_at >= ?`,
  ).bind(since7d).first<{ hours: number | null }>()

  const weakTrades = await db.prepare(
    `SELECT category, COUNT(*) AS projects,
            SUM(CASE WHEN quote_n = 0 THEN 1 ELSE 0 END) AS unanswered
     FROM (
       SELECT LOWER(TRIM(p.category)) AS category,
              (SELECT COUNT(*) FROM quotes q
               WHERE q.project_id = p.id AND q.status IN ('sent','accepted')) AS quote_n
       FROM projects p
       WHERE p.created_at >= ? AND TRIM(COALESCE(p.category,'')) != ''
     )
     GROUP BY category
     ORDER BY unanswered DESC, projects DESC
     LIMIT 8`,
  ).bind(since7d).all<{ category: string; projects: number; unanswered: number }>()

  const response_rate =
    fanouts_7d > 0 ? Math.round((fanout_responses_7d / fanouts_7d) * 1000) / 10 : null
  const quote_rate =
    projects_7d > 0 ? Math.round((quotes_7d / projects_7d) * 10) / 10 : null
  const booking_rate =
    projects_7d > 0 ? Math.round((bookings_7d / projects_7d) * 1000) / 10 : null
  const avg_matches =
    projects_7d > 0 ? Math.round((fanouts_7d / projects_7d) * 10) / 10 : null

  return {
    window_days: 7,
    supply: {
      total_pros: await scalar(db, "SELECT COUNT(*) n FROM users WHERE role='pro' AND deleted_at IS NULL"),
      live_pros,
      verified_pros,
      subscribed_pros,
      matchable_pros,
    },
    funnel_7d: {
      projects: projects_7d,
      projects_per_day: Math.round((projects_7d / 7) * 10) / 10,
      fanouts: fanouts_7d,
      avg_matches_per_project: avg_matches,
      quotes: quotes_7d,
      bookings: bookings_7d,
      fanout_response_rate_pct: response_rate,
      quotes_per_project: quote_rate,
      booking_rate_pct: booking_rate,
      avg_hours_to_first_quote: avgTtfq?.hours != null
        ? Math.round(Number(avgTtfq.hours) * 10) / 10
        : null,
      stale_open_no_quote: stale_no_quote,
    },
    weak_trades_7d: weakTrades.results ?? [],
  }
}

/** Atomic claim on the fanout row itself: prefs that skip the in-app row,
 *  or deleting that row, can never make the reminder email repeat. */
export async function claimLeadResponseReminder(db: D1Database, projectId: string, proId: string): Promise<boolean> {
  const r = await db.prepare(
    `UPDATE project_fanout SET response_reminder_claimed_at = ?
      WHERE project_id = ? AND pro_id = ? AND response_reminder_claimed_at IS NULL`,
  ).bind(nowIso(), projectId, proId).run()
  return (r.meta?.changes ?? 0) === 1
}

/** Pros notified on an open lead who have not quoted — for response reminders. */
export async function listFanoutNeedingResponseReminder(
  db: D1Database, limit = 40,
): Promise<{ project_id: string; pro_id: string; category: string; title: string; area: string }[]> {
  const { results } = await db.prepare(
    `SELECT pf.project_id AS project_id, pf.pro_id AS pro_id,
            p.category AS category, p.title AS title, p.address AS address
     FROM project_fanout pf
     JOIN projects p ON p.id = pf.project_id
     WHERE p.status IN ('open','quoted')
       AND pf.response_reminder_claimed_at IS NULL
       AND pf.notified_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-4 hours')
       AND pf.notified_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-48 hours')
       AND NOT EXISTS (
         SELECT 1 FROM quotes q
         WHERE q.project_id = pf.project_id AND q.pro_id = pf.pro_id AND q.status != 'withdrawn'
       )
     ORDER BY pf.notified_at ASC
     LIMIT ?`,
  ).bind(limit).all<{ project_id: string; pro_id: string; category: string; title: string; address: string }>()

  return (results ?? []).map((r) => {
    const zip = String(r.address || '').match(/\b(\d{5})\b/)?.[1]
    return {
      project_id: r.project_id,
      pro_id: r.pro_id,
      category: r.category,
      title: r.title,
      area: zip || 'your area',
    }
  })
}

export async function adminListUsers(db: D1Database, opts: { role?: string; status?: string; q?: string }) {
  const where: string[] = ['u.deleted_at IS NULL']
  const args: unknown[] = []
  if (opts.role) { where.push('u.role = ?'); args.push(opts.role) }
  if (opts.status) { where.push('u.status = ?'); args.push(opts.status) }
  if (opts.q && opts.q.trim()) {
    const like = sqlLikeContains(opts.q)
    where.push("(u.email LIKE ? ESCAPE '\\' OR u.full_name LIKE ? ESCAPE '\\')")
    args.push(like, like)
  }
  const { results } = await db.prepare(
    `SELECT u.id, u.role, u.email, u.full_name, u.status, u.created_at,
            u.referred_by_representative_id,
            r.referral_code AS representative_code
     FROM users u
     LEFT JOIN representatives r ON r.user_id = u.referred_by_representative_id
     WHERE ${where.join(' AND ')} ORDER BY u.created_at DESC LIMIT 200`,
  ).bind(...args).all<any>()
  return results ?? []
}

const ACCOUNT_ROLES = new Set(['homeowner', 'pro', 'realtor', 'representative', 'admin'])
const ACCOUNT_STATUSES = new Set(['active', 'suspended', 'banned', 'deactivated', 'retired'])
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/
export const RETIRED_PASSWORD_HASH = '0'.repeat(64)
export const RETIRED_PASSWORD_SALT = '0'.repeat(32)
const RETIRE_AUDIT_REASON = 'Retired the account. Login removed. Email can be registered again. Billing records were kept and Stripe was not changed.'

export function validAccountId(id: string): boolean {
  return ACCOUNT_ID_RE.test(id)
}

function eligibleAccountWhere(alias = ''): string {
  const p = alias ? `${alias}.` : ''
  return `${p}id = ? AND ${p}role != 'admin' AND ${p}id != ?
    AND NOT (
      ${p}email = 'retired+' || ${p}id || '@accounts.invalid'
      AND ${p}auth_provider = 'retired'
      AND ${p}deleted_at IS NOT NULL
    )`
}

export function accountDeleteDecision(
  row: { id: string; role: string; status?: string; deleted_at?: string | null; auth_provider?: string | null },
  actorId: string,
): { eligible: boolean; block_reason: string | null; display_status: string } {
  const retired = !!row.deleted_at && row.auth_provider === 'retired'
  const display_status = retired ? 'retired' : (row.deleted_at ? 'closed' : String(row.status || 'active'))
  if (row.id === actorId) {
    return { eligible: false, block_reason: 'You cannot delete your own account.', display_status }
  }
  if (row.role === 'admin') {
    return { eligible: false, block_reason: 'Admin accounts cannot be deleted.', display_status }
  }
  if (retired) {
    return { eligible: false, block_reason: 'This account is already retired.', display_status }
  }
  return { eligible: true, block_reason: null, display_status }
}

export async function adminSearchAccounts(
  db: D1Database,
  actorId: string,
  opts: { q?: string; role?: string; status?: string },
) {
  const q = String(opts.q || '').trim().slice(0, 120)
  const role = ACCOUNT_ROLES.has(String(opts.role || '')) ? String(opts.role) : ''
  const status = ACCOUNT_STATUSES.has(String(opts.status || '')) ? String(opts.status) : ''
  const where: string[] = []
  const args: unknown[] = []
  if (role) {
    where.push('u.role = ?')
    args.push(role)
  } else if (!q) {
    where.push("u.role != 'admin'")
  }
  if (status === 'retired') where.push('u.deleted_at IS NOT NULL')
  else if (status) {
    where.push('u.status = ? AND u.deleted_at IS NULL')
    args.push(status)
  }
  if (q) {
    const like = sqlLikeContains(q.toLowerCase())
    where.push(`(u.id = ? OR LOWER(u.email) LIKE ? ESCAPE '\\' OR LOWER(IFNULL(u.full_name, '')) LIKE ? ESCAPE '\\' OR LOWER(u.id) LIKE ? ESCAPE '\\')`)
    args.push(q, like, like, like)
  }
  const { results } = await db.prepare(
    `SELECT u.id, u.role, u.email, u.full_name, u.status, u.auth_provider, u.created_at, u.deleted_at
     FROM users u
     WHERE ${where.join(' AND ') || '1 = 1'}
     ORDER BY u.created_at DESC
     LIMIT 50`,
  ).bind(...args).all<any>()
  return (results ?? []).map((row) => {
    const decision = accountDeleteDecision(row, actorId)
    return {
      id: row.id,
      role: row.role,
      email: row.email,
      full_name: row.full_name,
      status: row.status,
      display_status: decision.display_status,
      created_at: row.created_at,
      eligible: decision.eligible,
      block_reason: decision.block_reason,
    }
  })
}

async function tableNames(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name != ?`,
  ).bind('').all<{ name: string }>()
  return new Set((results ?? []).map((row) => row.name))
}

export function buildAdminRetireStatements(input: {
  userId: string
  actorId: string
  actionId: string
  now: string
  tables: Set<string>
}): Array<{ sql: string; params: unknown[] }> {
  const who = [input.userId, input.actorId]
  const steps: Array<{ sql: string; params: unknown[] }> = []
  const dropIf = (table: string, sql: string, params: unknown[]) => {
    if (input.tables.has(table)) steps.push({ sql, params })
  }
  dropIf('sessions', `DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE ${eligibleAccountWhere()})`, who)
  dropIf('email_tokens', `DELETE FROM email_tokens WHERE user_id IN (SELECT id FROM users WHERE ${eligibleAccountWhere()})`, who)
  dropIf('twofa_codes', `DELETE FROM twofa_codes WHERE user_id IN (SELECT id FROM users WHERE ${eligibleAccountWhere()})`, who)
  dropIf('push_devices', `DELETE FROM push_devices WHERE user_id IN (SELECT id FROM users WHERE ${eligibleAccountWhere()})`, who)
  dropIf('temp_logins', `DELETE FROM temp_logins WHERE user_id IN (SELECT id FROM users WHERE ${eligibleAccountWhere()})`, who)
  dropIf(
    'signup_codes',
    `DELETE FROM signup_codes WHERE lower(email) IN (SELECT lower(email) FROM users WHERE ${eligibleAccountWhere()})`,
    who,
  )
  dropIf(
    'signup_code_claims',
    `DELETE FROM signup_code_claims WHERE lower(email) IN (SELECT lower(email) FROM users WHERE ${eligibleAccountWhere()})`,
    who,
  )
  dropIf(
    'oauth_role_tickets',
    `DELETE FROM oauth_role_tickets WHERE EXISTS (
      SELECT 1 FROM users u
      WHERE ${eligibleAccountWhere('u')}
        AND instr(oauth_role_tickets.accounts_json, '"' || u.id || '"') > 0
    )`,
    who,
  )
  dropIf(
    'representatives',
    `UPDATE representatives SET status = 'disabled', updated_at = ?
     WHERE status = 'active' AND user_id IN (SELECT id FROM users WHERE ${eligibleAccountWhere()})`,
    [input.now, ...who],
  )
  steps.push({
    sql: `INSERT INTO admin_actions (id, admin_id, action, target_type, target_id, reason)
      SELECT ?, ?, 'retire_account', 'user', ?, ?
      WHERE EXISTS (SELECT 1 FROM users WHERE ${eligibleAccountWhere()})`,
    params: [input.actionId, input.actorId, input.userId, RETIRE_AUDIT_REASON, ...who],
  })
  steps.push({
    sql: `UPDATE users SET
        email = 'retired+' || id || '@accounts.invalid',
        password_hash = ?,
        password_salt = ?,
        full_name = '',
        phone = NULL,
        address = NULL,
        lat = NULL,
        lng = NULL,
        avatar_key = NULL,
        apple_sub = NULL,
        twofa_enabled = 0,
        auth_provider = 'retired',
        status = 'deactivated',
        deleted_at = COALESCE(deleted_at, ?),
        updated_at = ?
      WHERE ${eligibleAccountWhere()}`,
    params: [RETIRED_PASSWORD_HASH, RETIRED_PASSWORD_SALT, input.now, input.now, ...who],
  })
  return steps
}

export async function adminAccountManagementDetail(db: D1Database, actorId: string, id: string) {
  if (!validAccountId(id)) return { error: 'invalid_id' as const }
  const row = await db.prepare(
    `SELECT id, role, email, full_name, status, auth_provider, created_at, deleted_at, email_verified_at,
            CASE WHEN stripe_customer_id IS NOT NULL AND TRIM(stripe_customer_id) != '' THEN 1 ELSE 0 END AS has_stripe_customer
     FROM users WHERE id = ?`,
  ).bind(id).first<any>()
  if (!row) return { error: 'not_found' as const }
  const decision = accountDeleteDecision(row, actorId)
  const tables = await tableNames(db)
  const subscription = await db.prepare(
    `SELECT plan, status, current_period_end, cancel_at_period_end
     FROM subscriptions WHERE user_id = ?`,
  ).bind(id).first<any>()
  const bookings = tables.has('bookings')
    ? await db.prepare(
      `SELECT COUNT(*) AS n FROM bookings
       WHERE (homeowner_id = ? OR pro_id = ?) AND status IN ('confirmed','in_progress')`,
    ).bind(id, id).first<{ n: number }>()
    : { n: 0 }
  const commissions = tables.has('representative_commissions')
    ? await db.prepare(
      `SELECT COUNT(*) AS n FROM representative_commissions
       WHERE (representative_id = ? OR service_provider_id = ?)
         AND status IN ('pending','processing','available')`,
    ).bind(id, id).first<{ n: number }>()
    : { n: 0 }
  const claims = tables.has('payment_claims')
    ? await db.prepare(
      `SELECT COUNT(*) AS n FROM payment_claims
       WHERE (homeowner_id = ? OR pro_id = ?) AND status = 'open'`,
    ).bind(id, id).first<{ n: number }>()
    : { n: 0 }
  const billing = tables.has('billing_events')
    ? await db.prepare(`SELECT COUNT(*) AS n FROM billing_events WHERE user_id = ?`).bind(id).first<{ n: number }>()
    : { n: 0 }
  const connect = tables.has('connect_accounts')
    ? await db.prepare(
      `SELECT 1 AS n FROM connect_accounts
       WHERE user_id = ? AND stripe_account_id IS NOT NULL AND TRIM(stripe_account_id) != ''`,
    ).bind(id).first<{ n: number }>()
    : null
  const warnings: string[] = []
  if (subscription && subscription.status && subscription.status !== 'canceled') {
    warnings.push(`This account has a ${subscription.status} ${subscription.plan} subscription. Deleting the account does not cancel Stripe billing.`)
  }
  if (Number(row.has_stripe_customer) === 1) {
    warnings.push('A Stripe customer is still attached to this account. Retirement does not change Stripe.')
  }
  if (connect) warnings.push('A Stripe Connect account is on file. Retirement does not close it.')
  const activeBookings = Number(bookings?.n ?? 0)
  if (activeBookings > 0) {
    warnings.push(`${activeBookings} active booking${activeBookings === 1 ? '' : 's'} stay on record. Retirement does not cancel them.`)
  }
  const unpaid = Number(commissions?.n ?? 0)
  if (unpaid > 0) {
    warnings.push(`${unpaid} unpaid commission record${unpaid === 1 ? '' : 's'} stay on the ledger.`)
  }
  const openClaims = Number(claims?.n ?? 0)
  if (openClaims > 0) {
    warnings.push(`${openClaims} open payment claim${openClaims === 1 ? '' : 's'} stay on record. Retirement does not refund them.`)
  }
  const billingCount = Number(billing?.n ?? 0)
  if (billingCount > 0) {
    warnings.push(`${billingCount} billing record${billingCount === 1 ? '' : 's'} stay on this account.`)
  }
  return {
    account: {
      id: row.id,
      role: row.role,
      email: row.email,
      full_name: row.full_name,
      status: row.status,
      display_status: decision.display_status,
      created_at: row.created_at,
      email_verified: !!row.email_verified_at,
      has_stripe_customer: Number(row.has_stripe_customer) === 1,
      eligible: decision.eligible,
      block_reason: decision.block_reason,
      subscription: subscription
        ? {
          plan: subscription.plan,
          status: subscription.status,
          current_period_end: subscription.current_period_end,
          cancel_at_period_end: Number(subscription.cancel_at_period_end) === 1,
        }
        : null,
      active_bookings: activeBookings,
      unpaid_commissions: unpaid,
      open_payment_claims: openClaims,
      billing_records: billingCount,
      warnings,
    },
  }
}

export type RetireAccountResult =
  | { ok: true; already_retired: boolean; account_id: string }
  | { ok: false; error: 'invalid_id' | 'not_found' | 'admin_protected' | 'self' }

export async function retireAdminAccount(
  db: D1Database,
  actorId: string,
  userId: string,
): Promise<RetireAccountResult> {
  if (!validAccountId(actorId) || !validAccountId(userId)) return { ok: false, error: 'invalid_id' }
  const row = await db.prepare(
    `SELECT id, role, auth_provider, deleted_at FROM users WHERE id = ?`,
  ).bind(userId).first<{ id: string; role: string; auth_provider: string | null; deleted_at: string | null }>()
  if (!row) return { ok: false, error: 'not_found' }
  if (row.id === actorId) return { ok: false, error: 'self' }
  if (row.role === 'admin') return { ok: false, error: 'admin_protected' }
  if (row.deleted_at && row.auth_provider === 'retired') {
    return { ok: true, already_retired: true, account_id: row.id }
  }
  const tables = await tableNames(db)
  const statements = buildAdminRetireStatements({
    userId,
    actorId,
    actionId: uuid(),
    now: nowIso(),
    tables,
  })
  const results = await db.batch(statements.map((step) => db.prepare(step.sql).bind(...step.params)))
  const updated = Number(results[results.length - 1]?.meta?.changes ?? 0)
  if (updated > 0) return { ok: true, already_retired: false, account_id: userId }
  const again = await db.prepare(
    `SELECT id, role, auth_provider, deleted_at FROM users WHERE id = ?`,
  ).bind(userId).first<{ id: string; role: string; auth_provider: string | null; deleted_at: string | null }>()
  if (again?.deleted_at && again.auth_provider === 'retired') {
    return { ok: true, already_retired: true, account_id: userId }
  }
  if (again?.id === actorId) return { ok: false, error: 'self' }
  if (again?.role === 'admin') return { ok: false, error: 'admin_protected' }
  return { ok: false, error: 'not_found' }
}

// ── Admin: marketplace transactions & dispute resolution ──────────────────────
// Every project with its parties, quote totals, the accepted price, and booking.
export async function adminListProjects(db: D1Database, opts?: { q?: string; status?: string }) {
  const where = ['1 = 1']
  const args: unknown[] = []
  const status = String(opts?.status || '').trim()
  const q = String(opts?.q || '').trim().toLowerCase()
  if (status && status !== 'all') {
    where.push('p.status = ?')
    args.push(status)
  }
  if (q) {
    where.push("(LOWER(p.title) LIKE ? ESCAPE '\\' OR LOWER(IFNULL(p.category, '')) LIKE ? ESCAPE '\\' OR LOWER(IFNULL(ho.full_name, '')) LIKE ? ESCAPE '\\')")
    const like = sqlLikeContains(q)
    args.push(like, like, like)
  }
  const stmt = db.prepare(
    `SELECT p.id, p.title, p.category, p.status, p.address, p.created_at, p.updated_at,
            p.budget_min_cents, p.budget_max_cents,
            ho.id AS owner_id, ho.full_name AS owner_name, ho.email AS owner_email,
            (SELECT COUNT(*) FROM quotes q WHERE q.project_id = p.id) AS quote_count,
            (SELECT COALESCE(SUM(q.amount_cents), 0) FROM quotes q WHERE q.project_id = p.id) AS quoted_total_cents,
            aq.amount_cents AS accepted_amount_cents,
            pro.id AS pro_id, COALESCE(NULLIF(pp.business_name, ''), pro.full_name) AS pro_name, pro.email AS pro_email,
            b.id AS booking_id, b.status AS booking_status, b.scheduled_at AS scheduled_at
     FROM projects p
     JOIN users ho ON ho.id = p.owner_id
     LEFT JOIN quotes aq ON aq.project_id = p.id AND aq.status = 'accepted'
     LEFT JOIN users pro ON pro.id = aq.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = aq.pro_id
     LEFT JOIN bookings b ON b.source_type = 'quote' AND b.project_id = p.id
     WHERE ${where.join(' AND ')}
     ORDER BY p.created_at DESC LIMIT 300`,
  )
  const { results } = await (args.length ? stmt.bind(...args) : stmt).all<any>()
  return results ?? []
}

export async function adminListQuickJobs(db: D1Database) {
  const { results } = await db.prepare(
    `SELECT qj.id, qj.category, qj.description, qj.status, qj.address, qj.created_at, qj.updated_at, qj.preferred_date,
            ho.id AS owner_id, ho.full_name AS owner_name, ho.email AS owner_email,
            (SELECT COUNT(*) FROM quick_job_bids bd WHERE bd.quick_job_id = qj.id) AS bid_count,
            (SELECT COALESCE(SUM(bd.amount_cents), 0) FROM quick_job_bids bd WHERE bd.quick_job_id = qj.id) AS bid_total_cents,
            ab.amount_cents AS accepted_amount_cents,
            pro.id AS pro_id, COALESCE(NULLIF(pp.business_name, ''), pro.full_name) AS pro_name, pro.email AS pro_email,
            b.id AS booking_id, b.status AS booking_status
     FROM quick_jobs qj
     JOIN users ho ON ho.id = qj.owner_id
     LEFT JOIN quick_job_bids ab ON ab.quick_job_id = qj.id AND ab.status = 'accepted'
     LEFT JOIN users pro ON pro.id = ab.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = ab.pro_id
     LEFT JOIN bookings b ON b.source_type = 'quick_job' AND b.quick_job_id = qj.id
     ORDER BY qj.created_at DESC LIMIT 300`,
  ).all<any>()
  return results ?? []
}

export type AdminCancelOutcome =
  | { ok: true; owner_id: string; pro_id: string | null; bookings: { id: string; homeowner_id: string }[] }
  | { ok: false; reason: 'missing' | 'conflict' }

// Dispute force-cancel. The parent update itself requires a still-cancellable status.
// Completed, closed, and already-cancelled projects are left alone. Booked and
// in-progress projects remain cancellable. Cleanup and the caller's notification
// run only after that update changes a row.
const PROJECT_CANCEL_FROM = "('open','quoted','booked','in_progress')"
const QUICK_JOB_CANCEL_FROM = "('open','awarded')"

export async function adminCancelProject(
  db: D1Database, projectId: string,
): Promise<AdminCancelOutcome> {
  const now = nowIso()
  const updated = await db.prepare(
    `UPDATE projects SET status='cancelled', updated_at=? WHERE id=? AND status IN ${PROJECT_CANCEL_FROM}`,
  ).bind(now, projectId).run()
  if ((updated.meta?.changes ?? 0) < 1) {
    const exists = await db.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first<{ id: string }>()
    return { ok: false, reason: exists ? 'conflict' : 'missing' }
  }
  const owner = await db.prepare('SELECT owner_id FROM projects WHERE id = ?').bind(projectId).first<{ owner_id: string }>()
  const acc = await db.prepare(
    "SELECT pro_id FROM quotes WHERE project_id = ? AND status = 'accepted'",
  ).bind(projectId).first<{ pro_id: string }>()
  const { results: activeBookings } = await db.prepare(
    "SELECT id, homeowner_id FROM bookings WHERE project_id = ? AND status IN ('confirmed','in_progress')",
  ).bind(projectId).all<{ id: string; homeowner_id: string }>()
  await db.prepare(
    "UPDATE quotes SET status='withdrawn', updated_at=? WHERE project_id=? AND status IN ('sent','accepted')",
  ).bind(now, projectId).run()
  const bookings: { id: string; homeowner_id: string }[] = []
  for (const b of activeBookings ?? []) {
    const cancelled = await db.prepare(
      "UPDATE bookings SET status='cancelled', cancel_reason='Cancelled by admin', updated_at=? WHERE id=? AND status IN ('confirmed','in_progress')",
    ).bind(now, b.id).run()
    if ((cancelled.meta?.changes ?? 0) > 0) bookings.push(b)
  }
  return { ok: true, owner_id: owner?.owner_id ?? '', pro_id: acc?.pro_id ?? null, bookings }
}

export async function adminCancelQuickJob(
  db: D1Database, jobId: string,
): Promise<AdminCancelOutcome> {
  const now = nowIso()
  const updated = await db.prepare(
    `UPDATE quick_jobs SET status='cancelled', updated_at=? WHERE id=? AND status IN ${QUICK_JOB_CANCEL_FROM}`,
  ).bind(now, jobId).run()
  if ((updated.meta?.changes ?? 0) < 1) {
    const exists = await db.prepare('SELECT id FROM quick_jobs WHERE id = ?').bind(jobId).first<{ id: string }>()
    return { ok: false, reason: exists ? 'conflict' : 'missing' }
  }
  const owner = await db.prepare('SELECT owner_id FROM quick_jobs WHERE id = ?').bind(jobId).first<{ owner_id: string }>()
  const acc = await db.prepare(
    "SELECT pro_id FROM quick_job_bids WHERE quick_job_id = ? AND status = 'accepted'",
  ).bind(jobId).first<{ pro_id: string }>()
  const { results: activeBookings } = await db.prepare(
    "SELECT id, homeowner_id FROM bookings WHERE quick_job_id = ? AND status IN ('confirmed','in_progress')",
  ).bind(jobId).all<{ id: string; homeowner_id: string }>()
  await db.prepare(
    "UPDATE quick_job_bids SET status='declined' WHERE quick_job_id=? AND status IN ('sent','accepted')",
  ).bind(jobId).run()
  const bookings: { id: string; homeowner_id: string }[] = []
  for (const b of activeBookings ?? []) {
    const cancelled = await db.prepare(
      "UPDATE bookings SET status='cancelled', cancel_reason='Cancelled by admin', updated_at=? WHERE id=? AND status IN ('confirmed','in_progress')",
    ).bind(now, b.id).run()
    if ((cancelled.meta?.changes ?? 0) > 0) bookings.push(b)
  }
  return { ok: true, owner_id: owner?.owner_id ?? '', pro_id: acc?.pro_id ?? null, bookings }
}

// Full activity dossier for one user — for admin "View user" / dispute review.
export async function adminUserActivity(db: D1Database, userId: string) {
  const [projects, quickJobs, quotes, bids, bookings, conversations] = await Promise.all([
    db.prepare(
      `SELECT id, title, category, status, created_at,
              (SELECT COUNT(*) FROM quotes q WHERE q.project_id = projects.id) AS quote_count
       FROM projects WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100`,
    ).bind(userId).all<any>(),
    db.prepare(
      `SELECT id, category, status, created_at,
              (SELECT COUNT(*) FROM quick_job_bids bd WHERE bd.quick_job_id = quick_jobs.id) AS bid_count
       FROM quick_jobs WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100`,
    ).bind(userId).all<any>(),
    db.prepare(
      `SELECT q.id, q.amount_cents, q.status, q.created_at, p.title AS project_title
       FROM quotes q JOIN projects p ON p.id = q.project_id
       WHERE q.pro_id = ? ORDER BY q.created_at DESC LIMIT 100`,
    ).bind(userId).all<any>(),
    db.prepare(
      `SELECT bd.id, bd.amount_cents, bd.status, bd.created_at, qj.category
       FROM quick_job_bids bd JOIN quick_jobs qj ON qj.id = bd.quick_job_id
       WHERE bd.pro_id = ? ORDER BY bd.created_at DESC LIMIT 100`,
    ).bind(userId).all<any>(),
    db.prepare(
      `SELECT b.id, b.status, b.amount_cents, b.scheduled_at, b.created_at,
              COALESCE(p.title, 'Quick Job') AS title,
              CASE WHEN b.homeowner_id = ? THEN 'homeowner' ELSE 'pro' END AS party
       FROM bookings b LEFT JOIN projects p ON p.id = b.project_id
       WHERE b.homeowner_id = ? OR b.pro_id = ? ORDER BY b.created_at DESC LIMIT 100`,
    ).bind(userId, userId, userId).all<any>(),
    db.prepare(
      `SELECT c.id, c.last_message_at,
              CASE WHEN c.participant_a = ? THEN c.participant_b ELSE c.participant_a END AS other_id,
              ou.full_name AS other_name,
              (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
              (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id = ?) AS sent_count
       FROM conversations c
       JOIN users ou ON ou.id = (CASE WHEN c.participant_a = ? THEN c.participant_b ELSE c.participant_a END)
       WHERE c.participant_a = ? OR c.participant_b = ?
       ORDER BY c.last_message_at IS NULL, c.last_message_at DESC LIMIT 100`,
    ).bind(userId, userId, userId, userId, userId).all<any>(),
  ])
  const reviewsWritten = await scalar(db, 'SELECT COUNT(*) n FROM reviews WHERE author_id = ?', userId)
  const reviewsReceived = await scalar(db, 'SELECT COUNT(*) n FROM reviews WHERE target_id = ?', userId)
  const receivedReviews = await db.prepare(
    `SELECT r.*,
            au.full_name AS author_name,
            COALESCE(NULLIF(pp.business_name, ''), au.full_name, 'User') AS company_name,
            tu.full_name AS target_name,
            COALESCE(NULLIF(p.title, ''), NULLIF(qj.description, '')) AS job_title
     FROM reviews r
     LEFT JOIN users au ON au.id = r.author_id
     LEFT JOIN users tu ON tu.id = r.target_id
     LEFT JOIN pro_profiles pp ON pp.user_id = r.author_id
     LEFT JOIN bookings b ON b.id = r.booking_id
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     WHERE r.target_id = ?
     ORDER BY r.created_at DESC LIMIT 100`,
  ).bind(userId).all<any>()
  const trust = await getTrustScore(db, userId)
  const proProfile = await db.prepare(
    'SELECT avg_rating, rating_count FROM pro_profiles WHERE user_id = ?',
  ).bind(userId).first<{ avg_rating: number | null; rating_count: number | null }>()
  return {
    projects: projects.results ?? [],
    quick_jobs: quickJobs.results ?? [],
    quotes: quotes.results ?? [],
    bids: bids.results ?? [],
    bookings: bookings.results ?? [],
    conversations: conversations.results ?? [],
    reviews: {
      written: reviewsWritten,
      received: reviewsReceived,
      items: receivedReviews.results ?? [],
      trust_score: Math.round(trust.avg * 100) / 100,
      trust_count: trust.n,
      pro_avg_rating: Number(proProfile?.avg_rating) || 0,
      pro_rating_count: Number(proProfile?.rating_count) || 0,
    },
  }
}

export async function getReviewById(db: D1Database, id: string): Promise<ReviewRow | null> {
  return db.prepare('SELECT * FROM reviews WHERE id = ?').bind(id).first<ReviewRow>()
}

export async function adminUpdateReview(
  db: D1Database,
  id: string,
  fields: { rating?: number; comment?: string | null; is_published?: boolean; expected_comment?: string | null },
): Promise<ReviewRow | 'conflict' | null> {
  const sets: string[] = []
  const args: unknown[] = []
  if (fields.rating != null) {
    sets.push('rating = ?')
    args.push(fields.rating)
  }
  if (fields.comment !== undefined) {
    sets.push('comment = ?')
    args.push(fields.comment)
  }
  if (fields.is_published !== undefined) {
    const published = fields.is_published ? 1 : 0
    sets.push('is_published = ?')
    args.push(published)
    sets.push('published_at = CASE WHEN ? = 1 THEN COALESCE(published_at, ?) ELSE NULL END')
    args.push(published, nowIso())
  }
  if (!sets.length) return getReviewById(db, id)
  let sql = `UPDATE reviews SET ${sets.join(', ')} WHERE id = ?`
  args.push(id)
  if (fields.comment !== undefined) {
    sql += ' AND ((? IS NULL AND comment IS NULL) OR comment = ?)'
    args.push(fields.expected_comment ?? null, fields.expected_comment ?? null)
  }
  const res = await db.prepare(sql).bind(...args).run()
  if ((res.meta?.changes ?? 0) < 1) {
    const still = await getReviewById(db, id)
    if (!still) return null
    return fields.comment !== undefined ? 'conflict' : null
  }
  const updated = await getReviewById(db, id)
  if (updated?.direction === 'hw_to_pro' && (fields.rating != null || fields.is_published !== undefined)) {
    await recomputeProRating(db, updated.target_id)
  }
  return updated
}

export async function adminDeleteReview(db: D1Database, id: string): Promise<ReviewRow | null> {
  const existing = await getReviewById(db, id)
  if (!existing) return null
  const removed = await db.prepare('DELETE FROM reviews WHERE id = ?').bind(id).run()
  if ((removed.meta?.changes ?? 0) < 1) return null
  if (existing.direction === 'hw_to_pro') {
    await recomputeProRating(db, existing.target_id)
  }
  return existing
}

export async function adminListConversations(db: D1Database, limit = 100) {
  const { results } = await db.prepare(
    `SELECT c.id, c.project_id, c.booking_id, c.last_message_at, c.created_at,
            a.id AS a_id, a.full_name AS a_name, a.role AS a_role, a.email AS a_email,
            b.id AS b_id, b.full_name AS b_name, b.role AS b_role, b.email AS b_email,
            (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_body,
            (SELECT attachment_name FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_attachment,
            (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
     FROM conversations c
     JOIN users a ON a.id = c.participant_a
     JOIN users b ON b.id = c.participant_b
     ORDER BY c.last_message_at IS NULL, c.last_message_at DESC
     LIMIT ?`,
  ).bind(limit).all<any>()
  return results ?? []
}

export async function adminListMessages(db: D1Database, conversationId: string, limit = 200) {
  const { results } = await db.prepare(
    `SELECT * FROM (
       SELECT m.*, u.full_name AS sender_name, u.role AS sender_role, u.email AS sender_email
       FROM messages m
       LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.conversation_id = ?
       ORDER BY m.created_at DESC
       LIMIT ?
     ) recent
     ORDER BY created_at ASC`,
  ).bind(conversationId, limit).all<any>()
  return results ?? []
}

export async function logAdminAction(
  db: D1Database, adminId: string, action: string, targetType?: string, targetId?: string, reason?: string,
): Promise<void> {
  await db.prepare(
    'INSERT INTO admin_actions (id, admin_id, action, target_type, target_id, reason) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(uuid(), adminId, action, targetType ?? null, targetId ?? null, reason ?? null).run()
}

// Ban cascade: set status banned, revoke sessions, withdraw active projects/quotes/bids,
// and pull the user's open/booked postings off the marketplace. Active BOOKINGS are handled
// by the route (banUserEverywhere in admin.ts) because cancelling them also refunds escrow.
export async function banUserCascade(db: D1Database, userId: string): Promise<boolean> {
  // The status write is its own statement. Later cleanup must not run when this
  // matches nothing (already banned, or the account became an admin).
  const updated = await db.prepare(
    "UPDATE users SET status='banned', updated_at=? WHERE id=? AND role != 'admin' AND status != 'banned'",
  ).bind(nowIso(), userId).run()
  if ((updated.meta?.changes ?? 0) < 1) return false
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE user_id=?').bind(userId),
    db.prepare("UPDATE projects SET status='cancelled', updated_at=? WHERE owner_id=? AND status IN ('open','quoted','booked','in_progress')").bind(nowIso(), userId),
    db.prepare("UPDATE quick_jobs SET status='cancelled', updated_at=? WHERE owner_id=? AND status IN ('open','awarded')").bind(nowIso(), userId),
    db.prepare("UPDATE quotes SET status='withdrawn', updated_at=? WHERE pro_id=? AND status='sent'").bind(nowIso(), userId),
    db.prepare("UPDATE quick_job_bids SET status='declined' WHERE pro_id=? AND status='sent'").bind(userId),
    // A banned affiliate must not keep an active referral row.
    db.prepare(
      `UPDATE representatives SET status = 'disabled', updated_at = ? WHERE user_id = ? AND status = 'active'`,
    ).bind(nowIso(), userId),
  ])
  return true
}

/** Turn off an active referral row. No-op for accounts that are not affiliates. */
export async function disableRepresentativeRecordIfActive(db: D1Database, userId: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE representatives SET status = 'disabled', updated_at = ? WHERE user_id = ? AND status = 'active'`,
  ).bind(nowIso(), userId).run()
  return (res.meta?.changes ?? 0) > 0
}

// Bookings still in flight for a user (either side) — the ban flow cancels + refunds these.
export async function listActiveBookingsForUser(db: D1Database, userId: string): Promise<BookingRow[]> {
  const { results } = await db.prepare(
    "SELECT * FROM bookings WHERE (homeowner_id = ? OR pro_id = ?) AND status IN ('confirmed','in_progress')",
  ).bind(userId, userId).all<BookingRow>()
  return results ?? []
}

export async function adminListReports(db: D1Database, status = 'open') {
  // Enriched with the reporter's identity and, for user-targeted reports, the target's name —
  // so the moderation queue shows people, not raw ids.
  const { results } = await db.prepare(
    `SELECT r.*, rep.full_name AS reporter_name, rep.email AS reporter_email, rep.role AS reporter_role,
            tu.full_name AS target_name
     FROM reports r
     LEFT JOIN users rep ON rep.id = r.reporter_id
     LEFT JOIN users tu ON r.target_type = 'user' AND tu.id = r.target_id
     WHERE r.status = ? ORDER BY r.created_at DESC LIMIT 200`,
  ).bind(status).all<any>()
  return results ?? []
}

export async function getReport(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM reports WHERE id = ?').bind(id).first<any>()
}

export async function resolveReport(db: D1Database, id: string, resolution: string, adminId: string): Promise<boolean> {
  const res = await db.prepare(
    "UPDATE reports SET status='resolved', resolution=?, resolved_by=?, resolved_at=? WHERE id=? AND status='open'",
  ).bind(resolution, adminId, nowIso(), id).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function createReport(
  db: D1Database, d: { reporter_id?: string; target_type: string; target_id: string; reason: string },
): Promise<string> {
  const id = uuid()
  await db.prepare('INSERT INTO reports (id, reporter_id, target_type, target_id, reason) VALUES (?, ?, ?, ?, ?)')
    .bind(id, d.reporter_id ?? null, d.target_type, d.target_id, d.reason).run()
  return id
}

// Everyone currently paying for a plan — used when the admin changes that plan's price
// (each Stripe subscription is rolled to the new Price and the subscriber is notified).
export async function listActiveSubscriptionsForPlan(
  db: D1Database, plan: string,
): Promise<{ user_id: string; stripe_subscription_id: string | null; status: string }[]> {
  const { results } = await db.prepare(
    "SELECT user_id, stripe_subscription_id, status FROM subscriptions WHERE plan = ? AND status IN ('active','trialing','past_due')",
  ).bind(plan).all<any>()
  return results ?? []
}

// Active (paying) subscriptions grouped by plan — used for real monthly-revenue (MRR).
// Admin-cleanup (Dec 22, 2026): ONE definition of a "current" subscription
// for every admin display (Overview count, Subscriptions bars, Owner
// Settings payer counts, MRR). p453 (audit 242) set the rule for MRR:
// actually in a paid period right now -- no lapsed rows whose period
// already ended, and no stub/comp rows (free access is not revenue).
// Before this, each admin page counted differently (62 vs 61 vs 63).
export const CURRENT_SUB_SQL =
  "status IN ('active','trialing')" +
  " AND (current_period_end IS NULL OR current_period_end > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))" +
  " AND COALESCE(stripe_subscription_id, '') NOT LIKE 'sub_stub%'" +
  " AND COALESCE(external_id, '') NOT LIKE 'sub_stub%'" +
  // Live-accounts only (Dec 22, 2026): retiring an account tombstones
  // the user row but leaves its subscription rows behind. Those orphan
  // rows (RP / Demo Realtor demo subs, the retired Stripe test pile)
  // kept the Overview count and MRR reading 8 / $64.10 when the true
  // live number was lower. The Subscriptions LIST already joins users
  // and filters u.deleted_at IS NULL; every bare-subscriptions count
  // now applies the same rule, so Overview, the status bars, per-plan
  // counts and MRR all agree with the list. Display counting only --
  // the rows themselves are not deleted.
  " AND EXISTS (SELECT 1 FROM users u WHERE u.id = subscriptions.user_id AND u.deleted_at IS NULL)"

/** Current (in-period, non-stub) active+trialing count for one plan -- display only. */
// Same shared definition as CURRENT_SUB_SQL, aliased to `s` for the
// users-JOIN-subscriptions admin list (adminListSubscriptions).
const CURRENT_SUB_SQL_S =
  "s.status IN ('active','trialing')" +
  " AND (s.current_period_end IS NULL OR s.current_period_end > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))" +
  " AND COALESCE(s.stripe_subscription_id, '') NOT LIKE 'sub_stub%'" +
  " AND COALESCE(s.external_id, '') NOT LIKE 'sub_stub%'"
const CURRENT_PAST_DUE_SQL_S =
  "s.status = 'past_due'" +
  " AND (s.current_period_end IS NULL OR s.current_period_end > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))" +
  " AND COALESCE(s.stripe_subscription_id, '') NOT LIKE 'sub_stub%'" +
  " AND COALESCE(s.external_id, '') NOT LIKE 'sub_stub%'"

export async function countCurrentSubscriptionsForPlan(db: D1Database, plan: string): Promise<number> {
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM subscriptions WHERE plan = ? AND " + CURRENT_SUB_SQL,
  ).bind(plan).first<{ n: number }>()
  return row?.n ?? 0
}

export async function activeSubscriptionsByPlan(db: D1Database): Promise<{ plan: string; n: number }[]> {
  const { results } = await db.prepare(
    // p453 (audit 242): MRR counts only rows that are actually in a
    // paid period right now — no lapsed rows whose period already
    // ended, and no stub/comp rows (free access is not revenue).
    `SELECT plan, COUNT(*) AS n FROM subscriptions WHERE ${CURRENT_SUB_SQL} GROUP BY plan`,
  ).all<{ plan: string; n: number }>()
  return results ?? []
}

function mapAdminSubscriptionRow(row: any) {
  return {
    ...row,
    status: row.status || 'none',
    plan: row.plan || null,
  }
}

export async function adminListSubscriptions(db: D1Database, opts?: { q?: string; status?: string; role?: string }) {
  const q = String(opts?.q || '').trim()
  const status = String(opts?.status || '').trim()
  const role = opts?.role === 'pro' || opts?.role === 'realtor' || opts?.role === 'homeowner' ? opts.role : ''
  const where = ['u.deleted_at IS NULL']
  const args: unknown[] = []
  if (role) {
    where.push('u.role = ?')
    args.push(role)
  }
  if (status === 'none') where.push('s.id IS NULL')
  else if (status && status !== 'all') {
    where.push('s.status = ?')
    args.push(status)
  }
  if (q) {
    const like = sqlLikeContains(q.toLowerCase())
    where.push(`u.role IN ('pro', 'realtor', 'homeowner') AND (LOWER(u.email) LIKE ? ESCAPE '\\' OR LOWER(IFNULL(u.full_name, '')) LIKE ? ESCAPE '\\' OR u.id = ?)`)
    args.push(like, like, q)
  } else if (!status || status === 'all') {
    where.push(`(u.role IN ('pro', 'realtor') OR s.id IS NOT NULL)`)
  } else if (!role) {
    where.push(`u.role IN ('pro', 'realtor', 'homeowner')`)
  }
  // Admin-3fixes (Dec 22, 2026): the list must agree with the top
  // counts. Active/trialing rows show only when current (in-period,
  // non-stub -- the shared CURRENT_SUB_SQL definition, aliased to s);
  // past_due rows only when genuinely current (Kevin Hernandez:
  // past due, period ends Jan 2027). Lapsed/stub rows stay in the
  // table for history but leave this list. Display filtering only.
  if (status === 'active' || status === 'trialing') {
    where.push(`(${CURRENT_SUB_SQL_S})`)
  } else if (status === 'past_due') {
    where.push(`(${CURRENT_PAST_DUE_SQL_S})`)
  } else if (!status || status === 'all') {
    where.push(`(s.id IS NULL OR s.status NOT IN ('active', 'trialing', 'past_due') OR ${CURRENT_SUB_SQL_S} OR ${CURRENT_PAST_DUE_SQL_S})`)
  }
  const stmt = db.prepare(
    `SELECT u.id AS user_id, u.email, u.full_name, u.role, u.status AS user_status,
            s.id, s.plan, s.status, s.current_period_end, s.cancel_at_period_end,
            s.stripe_subscription_id, s.stripe_customer_id, s.updated_at
     FROM users u
     LEFT JOIN subscriptions s ON s.user_id = u.id
     WHERE ${where.join(' AND ')}
     ORDER BY CASE WHEN s.id IS NULL THEN 0 ELSE 1 END,
              COALESCE(s.updated_at, u.created_at) DESC
     LIMIT 300`,
  )
  const { results } = await (args.length ? stmt.bind(...args) : stmt).all<any>()
  return (results ?? []).map(mapAdminSubscriptionRow)
}

export async function listCharities(db: D1Database, status?: string) {
  const sql = status ? 'SELECT * FROM charities WHERE status = ? ORDER BY created_at DESC'
    : 'SELECT * FROM charities ORDER BY created_at DESC'
  const { results } = status ? await db.prepare(sql).bind(status).all<any>() : await db.prepare(sql).all<any>()
  return results ?? []
}

export async function createCharity(
  db: D1Database, d: { name: string; ein?: string; description?: string; website?: string; nominated_by?: string },
): Promise<string> {
  const id = uuid()
  await db.prepare('INSERT INTO charities (id, name, ein, description, website, nominated_by) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, d.name, d.ein ?? null, d.description ?? null, d.website ?? null, d.nominated_by ?? null).run()
  return id
}

/** Approve or reject only while the charity is still pending. */
export async function setCharityStatus(
  db: D1Database, id: string, status: string, adminId: string,
): Promise<'missing' | 'conflict' | 'changed'> {
  const row = await db.prepare('SELECT id FROM charities WHERE id = ?').bind(id).first<{ id: string }>()
  if (!row) return 'missing'
  const res = await db.prepare(
    `UPDATE charities SET status = ?, reviewed_by = ?, reviewed_at = ?
     WHERE id = ? AND status = 'pending'`,
  ).bind(status, adminId, nowIso(), id).run()
  return (res.meta?.changes ?? 0) > 0 ? 'changed' : 'conflict'
}



export async function listProjectsNeedingQuoteReminder(db: D1Database): Promise<ProjectRow[]> {
  const cutoff = new Date(Date.now() - 24 * 3_600_000).toISOString()
  const { results } = await db.prepare(
    `SELECT p.* FROM projects p
     WHERE p.status IN ('open', 'quoted')
       AND p.created_at < ?
       AND p.no_quote_notified_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM quotes q
         WHERE q.project_id = p.id AND q.status IN ('sent', 'accepted')
       )
     ORDER BY p.created_at ASC
     LIMIT 100`,
  ).bind(cutoff).all<ProjectRow>()
  return results ?? []
}

/** #256: conditional claim — true only for the run that set the mark. */
export async function markProjectNoQuoteNotified(db: D1Database, projectId: string): Promise<boolean> {
  const r = await db.prepare('UPDATE projects SET no_quote_notified_at = ? WHERE id = ? AND no_quote_notified_at IS NULL')
    .bind(nowIso(), projectId).run()
  return (r.meta?.changes ?? 0) === 1
}

export interface ProjectExpiryRow {
  id: string; owner_id: string; title: string; category: string; created_at: string
}

/** #135: live projects old enough to warn about (the caller passes
 *  the 30-day close minus the 3-day warning lead), oldest first,
 *  bounded like every other hourly scan. */
export async function listProjectsForExpiryWarning(
  db: D1Database, cutoffIso: string,
): Promise<ProjectExpiryRow[]> {
  const { results } = await db.prepare(
    `SELECT id, owner_id, title, category, created_at FROM projects
     WHERE status IN ('open', 'quoted')
       AND expiry_warned_at IS NULL
       AND created_at <= ?
     ORDER BY created_at ASC
     LIMIT 200`,
  ).bind(cutoffIso).all<ProjectExpiryRow>()
  return results ?? []
}

/** #135: conditional claim — true only for the run that set the
 *  warning mark, so overlapping cron runs warn exactly once. */
export async function markProjectExpiryWarned(db: D1Database, projectId: string): Promise<boolean> {
  const r = await db.prepare(
    `UPDATE projects SET expiry_warned_at = ?
     WHERE id = ? AND expiry_warned_at IS NULL AND status IN ('open', 'quoted')`,
  ).bind(nowIso(), projectId).run()
  return (r.meta?.changes ?? 0) === 1
}

/** #135: live projects at or past their 30 days, oldest first. */
export async function listProjectsForExpiry(
  db: D1Database, cutoffIso: string,
): Promise<ProjectExpiryRow[]> {
  const { results } = await db.prepare(
    `SELECT id, owner_id, title, category, created_at FROM projects
     WHERE status IN ('open', 'quoted')
       AND created_at <= ?
     ORDER BY created_at ASC
     LIMIT 200`,
  ).bind(cutoffIso).all<ProjectExpiryRow>()
  return results ?? []
}

/** #135: the expiry claim itself — the conditional UPDATE is the
 *  mutex (the status must still be live), and it stamps expired_at
 *  so the row reads expired even though the status value is the
 *  existing 'closed'. Hired/finished projects (booked, in_progress,
 *  completed, cancelled) can never match the WHERE, so the expiry
 *  job can never close one. */
export async function expireProject(db: D1Database, projectId: string): Promise<boolean> {
  const now = nowIso()
  const r = await db.prepare(
    `UPDATE projects SET status = 'closed', expired_at = ?, updated_at = ?
     WHERE id = ? AND status IN ('open', 'quoted')`,
  ).bind(now, now, projectId).run()
  return (r.meta?.changes ?? 0) === 1
}

export async function listPreferredProIdsForRealtor(db: D1Database, realtorId: string): Promise<Set<string>> {
  // Saved is the single source of truth for the realtor shortlist
  // (Gabriel, Nov 27): migration 0086 folded preferred_contractors into
  // saved_pros, and unsaving a pro clears any legacy preferred row, so
  // this reads saved_pros only.
  const { results } = await db.prepare(
    'SELECT pro_id FROM saved_pros WHERE homeowner_id = ?',
  ).bind(realtorId).all<{ pro_id: string }>()
  return new Set((results ?? []).map((r) => r.pro_id))
}

/** Realtor owners in this lead page who already shortlisted this pro. One query per chunk. */
export async function listRealtorIdsPreferringPro(
  db: D1Database, proId: string, realtorIds: string[],
): Promise<Set<string>> {
  const ids = [...new Set(realtorIds.filter(Boolean))]
  if (!ids.length) return new Set()
  const preferred = new Set<string>()
  const chunkSize = 80
  const slices: string[][] = []
  for (let i = 0; i < ids.length; i += chunkSize) slices.push(ids.slice(i, i + chunkSize))
  const chunkRows = await Promise.all(slices.map(async (chunk) => {
    const placeholders = chunk.map(() => '?').join(',')
    const { results } = await db.prepare(
      `SELECT homeowner_id AS realtor_id FROM saved_pros WHERE pro_id = ? AND homeowner_id IN (${placeholders})`,
    ).bind(proId, ...chunk).all<{ realtor_id: string }>()
    return results ?? []
  }))
  for (const results of chunkRows) {
    for (const row of results) preferred.add(row.realtor_id)
  }
  return preferred
}

// ════════════════════════════════════════════════════════════════════════════
// Preferred contractors (realtor shortlist)
// ════════════════════════════════════════════════════════════════════════════

export async function listPreferredContractors(db: D1Database, realtorId: string) {
  const { results } = await db.prepare(
    `SELECT pc.*, u.full_name, u.email, pp.business_name, pp.categories, pp.logo_key
     FROM preferred_contractors pc
     JOIN users u ON u.id = pc.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = pc.pro_id
     WHERE pc.realtor_id = ? AND u.status = 'active'
     ORDER BY pc.sort_order ASC, pc.created_at ASC`,
  ).bind(realtorId).all<any>()
  return results ?? []
}

export async function addPreferredContractor(db: D1Database, realtorId: string, proId: string, note?: string) {
  const pro = await getUserById(db, proId)
  if (!pro || pro.role !== 'pro' || pro.status !== 'active') throw new Error('Invalid pro')
  await db.prepare(
    `INSERT INTO preferred_contractors (realtor_id, pro_id, note, created_at)
     VALUES (?, ?, ?, ?) ON CONFLICT(realtor_id, pro_id) DO UPDATE SET note = excluded.note`,
  ).bind(realtorId, proId, note ?? null, nowIso()).run()
}

export async function removePreferredContractor(db: D1Database, realtorId: string, proId: string) {
  await db.prepare('DELETE FROM preferred_contractors WHERE realtor_id = ? AND pro_id = ?')
    .bind(realtorId, proId).run()
}

export async function isPreferredContractor(db: D1Database, realtorId: string, proId: string): Promise<boolean> {
  const row = await db.prepare(
    'SELECT 1 FROM preferred_contractors WHERE realtor_id = ? AND pro_id = ?',
  ).bind(realtorId, proId).first()
  return !!row
}

// ════════════════════════════════════════════════════════════════════════════
// Booking marketplace payouts
// ════════════════════════════════════════════════════════════════════════════

export async function listPendingBookingPayouts(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare(
    "SELECT booking_id FROM booking_payments WHERE payout_status IN ('pending_connect', 'pending_funds', 'pending_charge')",
  ).all<{ booking_id: string }>()
  return (results ?? []).map((r) => r.booking_id)
}

export async function getBookingPayment(db: D1Database, bookingId: string) {
  return db.prepare('SELECT * FROM booking_payments WHERE booking_id = ?').bind(bookingId).first<any>()
}

export async function upsertBookingPayment(
  db: D1Database, d: {
    booking_id: string; amount_cents: number; platform_fee_cents: number; status: string
    charge_status?: string | null; payout_status?: string | null
    stripe_payment_intent_id?: string | null; stripe_transfer_id?: string | null
    stripe_refund_id?: string | null; captured_at?: string | null
    refunded_at?: string | null; released_at?: string | null
  },
): Promise<void> {
  await db.prepare(
    `INSERT INTO booking_payments (booking_id, amount_cents, platform_fee_cents, status, charge_status, payout_status,
       stripe_payment_intent_id, stripe_transfer_id, stripe_refund_id, captured_at, refunded_at, released_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(booking_id) DO UPDATE SET
       status = excluded.status,
       charge_status = COALESCE(excluded.charge_status, booking_payments.charge_status),
       payout_status = COALESCE(excluded.payout_status, booking_payments.payout_status),
       stripe_payment_intent_id = COALESCE(excluded.stripe_payment_intent_id, booking_payments.stripe_payment_intent_id),
       stripe_transfer_id = COALESCE(excluded.stripe_transfer_id, booking_payments.stripe_transfer_id),
       stripe_refund_id = COALESCE(excluded.stripe_refund_id, booking_payments.stripe_refund_id),
       captured_at = COALESCE(excluded.captured_at, booking_payments.captured_at),
       refunded_at = COALESCE(excluded.refunded_at, booking_payments.refunded_at),
       released_at = COALESCE(excluded.released_at, booking_payments.released_at)`,
  ).bind(
    d.booking_id, d.amount_cents, d.platform_fee_cents, d.status,
    d.charge_status ?? null, d.payout_status ?? null,
    d.stripe_payment_intent_id ?? null, d.stripe_transfer_id ?? null, d.stripe_refund_id ?? null,
    d.captured_at ?? null, d.refunded_at ?? null, d.released_at ?? null, nowIso(),
  ).run()
}

// Payment rows for a user's bookings, joined for earnings/summary views.
// For pros: their released + held funds. For homeowners: what they've paid.
export async function listBookingPaymentsForUser(
  db: D1Database, userId: string, role: string,
): Promise<any[]> {
  const col = role === 'pro' ? 'b.pro_id' : 'b.homeowner_id'
  const { results } = await db.prepare(
    `SELECT bp.*, b.status AS booking_status, b.homeowner_id, b.pro_id, b.scheduled_at, b.completed_at,
            COALESCE(p.title, 'Quick Job') AS title, COALESCE(p.category, qj.category) AS category
     FROM booking_payments bp
     JOIN bookings b ON b.id = bp.booking_id
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     WHERE ${col} = ?
     ORDER BY bp.created_at DESC`,
  ).bind(userId).all<any>()
  return results ?? []
}

// Find the booking a PaymentIntent belongs to (webhook fallback path).
export async function getBookingIdByPaymentIntent(db: D1Database, piId: string): Promise<string | null> {
  const row = await db.prepare(
    'SELECT booking_id FROM booking_payments WHERE stripe_payment_intent_id = ?',
  ).bind(piId).first<{ booking_id: string }>()
  return row?.booking_id ?? null
}

// ── Payment claims (property owner disputes held escrow) ───────────────────────────

export type PaymentClaimStatus = 'open' | 'refunded' | 'denied' | 'withdrawn'

export async function createPaymentClaim(
  db: D1Database,
  d: {
    booking_id: string; homeowner_id: string; pro_id: string
    reason: string; details?: string | null; amount_cents: number
  },
): Promise<{ id: string } | null> {
  const id = uuid()
  const now = nowIso()
  try {
    const res = await db.prepare(
      `INSERT INTO payment_claims
         (id, booking_id, homeowner_id, pro_id, reason, details, status, amount_cents, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    ).bind(
      id, d.booking_id, d.homeowner_id, d.pro_id, d.reason, d.details ?? null, d.amount_cents, now, now,
    ).run()
    if (!res.meta.changes) return null
    return { id }
  } catch {
    // Unique open-claim index → already has an open claim on this booking.
    return null
  }
}

export async function getOpenClaimForBooking(db: D1Database, bookingId: string) {
  return db.prepare(
    "SELECT * FROM payment_claims WHERE booking_id = ? AND status = 'open'",
  ).bind(bookingId).first<any>()
}

export async function getClaimById(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM payment_claims WHERE id = ?').bind(id).first<any>()
}

export async function listPaymentClaims(db: D1Database, status?: string): Promise<any[]> {
  const st = status && status !== 'all' ? status : null
  const { results } = await db.prepare(
    `SELECT c.*,
            hu.full_name AS homeowner_name, hu.email AS homeowner_email,
            COALESCE(NULLIF(pp.business_name, ''), pu.full_name) AS pro_name, pu.email AS pro_email,
            b.source_type, b.project_id, b.quick_job_id, b.status AS booking_status,
            bp.charge_status, bp.payout_status,
            COALESCE(p.title, 'Quick Job') AS title,
            COALESCE(p.category, qj.category) AS category
     FROM payment_claims c
     JOIN bookings b ON b.id = c.booking_id
     JOIN users hu ON hu.id = c.homeowner_id
     JOIN users pu ON pu.id = c.pro_id
     LEFT JOIN pro_profiles pp ON pp.user_id = c.pro_id
     LEFT JOIN booking_payments bp ON bp.booking_id = c.booking_id
     LEFT JOIN projects p ON p.id = b.project_id
     LEFT JOIN quick_jobs qj ON qj.id = b.quick_job_id
     WHERE (? IS NULL OR c.status = ?)
     ORDER BY CASE c.status WHEN 'open' THEN 0 ELSE 1 END, c.created_at DESC
     LIMIT 200`,
  ).bind(st, st).all<any>()
  return results ?? []
}

export async function resolvePaymentClaim(
  db: D1Database, id: string,
  status: 'refunded' | 'denied' | 'withdrawn',
  adminId: string | null, notes?: string | null,
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE payment_claims
     SET status = ?, admin_id = ?, admin_notes = ?, resolved_at = ?, updated_at = ?
     WHERE id = ? AND status = 'open'`,
  ).bind(status, adminId, notes ?? null, nowIso(), nowIso(), id).run()
  return (res.meta.changes ?? 0) > 0
}

export async function countOpenPaymentClaims(db: D1Database): Promise<number> {
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM payment_claims WHERE status = 'open'",
  ).first<{ n: number }>()
  return row?.n ?? 0
}

// ════════════════════════════════════════════════════════════════════════════
// Admin global search
// ════════════════════════════════════════════════════════════════════════════

/** Substring LIKE pattern. % and _ in the query stay literal characters. */
export function sqlLikeContains(raw: string): string {
  const escaped = String(raw).trim().replace(/[\\%_]/g, (ch) => `\\${ch}`)
  return `%${escaped}%`
}

export async function adminGlobalSearch(db: D1Database, q: string) {
  const trimmed = q.trim()
  if (!trimmed) return { users: [], projects: [], quick_jobs: [], reports: [], clients: [], contacts: [], messages: [] }
  const term = sqlLikeContains(trimmed)
  const [users, projects, quick_jobs, reports, clients, contacts, messages] = await Promise.all([
    db.prepare(
      `SELECT id, role, email, full_name, status FROM users
       WHERE deleted_at IS NULL AND (email LIKE ? ESCAPE '\\' OR full_name LIKE ? ESCAPE '\\') LIMIT 15`,
    ).bind(term, term).all<any>(),
    db.prepare(
      `SELECT id, owner_id, title, category, status, address FROM projects
       WHERE title LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\' LIMIT 15`,
    ).bind(term, term, term).all<any>(),
    db.prepare(
      `SELECT id, category, description, status, address FROM quick_jobs
       WHERE category LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\' LIMIT 15`,
    ).bind(term, term, term).all<any>(),
    db.prepare(
      `SELECT id, target_type, target_id, reason, status FROM reports
       WHERE reason LIKE ? ESCAPE '\\' OR target_id LIKE ? ESCAPE '\\' LIMIT 15`,
    ).bind(term, term).all<any>(),
    db.prepare(
      `SELECT id, realtor_id, name, email, address FROM clients WHERE name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' LIMIT 15`,
    ).bind(term, term).all<any>(),
    // Admin-cleanup (Dec 22, 2026): contact-form submissions live in their
    // own table and were invisible to admin search -- findable now.
    db.prepare(
      `SELECT id, name, email, subject, substr(message, 1, 160) AS snippet, created_at FROM contact_submissions
       WHERE name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR subject LIKE ? ESCAPE '\\' OR message LIKE ? ESCAPE '\\'
       ORDER BY created_at DESC LIMIT 15`,
    ).bind(term, term, term, term).all<any>(),
    // Message threads: search message bodies, return the conversation so
    // the admin can open it in Messages. Count-only metadata, no new inbox.
    db.prepare(
      `SELECT m.conversation_id AS id, m.conversation_id, substr(m.body, 1, 160) AS snippet, m.created_at,
              su.full_name AS sender_name, su.email AS sender_email
       FROM messages m JOIN users su ON su.id = m.sender_id
       WHERE m.body LIKE ? ESCAPE '\\'
       ORDER BY m.created_at DESC LIMIT 15`,
    ).bind(term).all<any>(),
  ])
  return {
    users: users.results ?? [],
    projects: projects.results ?? [],
    quick_jobs: quick_jobs.results ?? [],
    reports: reports.results ?? [],
    clients: clients.results ?? [],
    contacts: contacts.results ?? [],
    messages: messages.results ?? [],
  }
}

// ════════════════════════════════════════════════════════════════════════════
// Linked payment handles + chat payments (Settings → Linked Payments, chat Send)
// ════════════════════════════════════════════════════════════════════════════

export interface PaymentLinkRow { user_id: string; method: string; handle: string }

export async function listPaymentLinks(db: D1Database, userId: string): Promise<PaymentLinkRow[]> {
  const { results } = await db.prepare(
    'SELECT user_id, method, handle FROM payment_links WHERE user_id = ? ORDER BY method',
  ).bind(userId).all<PaymentLinkRow>()
  return results ?? []
}

export async function upsertPaymentLink(
  db: D1Database, userId: string, method: string, handle: string,
): Promise<void> {
  await db.prepare(
    `INSERT INTO payment_links (user_id, method, handle) VALUES (?, ?, ?)
     ON CONFLICT(user_id, method) DO UPDATE SET handle = excluded.handle, updated_at = ?`,
  ).bind(userId, method, handle, nowIso()).run()
}

export async function deletePaymentLink(db: D1Database, userId: string, method: string): Promise<void> {
  await db.prepare('DELETE FROM payment_links WHERE user_id = ? AND method = ?')
    .bind(userId, method).run()
}

// The chat Send menu may only reveal another user's handles to someone they already
// share a conversation with — handles are contact info, not public directory data.
export async function usersShareConversation(db: D1Database, a: string, b: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 AS x FROM conversations
     WHERE (participant_a = ?1 AND participant_b = ?2) OR (participant_a = ?2 AND participant_b = ?1)
     LIMIT 1`,
  ).bind(a, b).first<any>()
  return !!row
}

/** p454 (audit 60): is this pro actually discoverable right now --
 *  live visibility, a complete profile (name, trades, service ZIP),
 *  an active account, and a membership that is not lapsed when one is
 *  on file. Mirrors services/proVisibility.isProDirectoryListed for
 *  the data a SQL-side caller can see; the directory route remains
 *  the authority for search. */
export async function proIsColdContactListed(db: D1Database, proId: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT pp.visibility, pp.categories, pp.business_name, pp.service_area_zip,
            u.full_name, u.status AS account_status,
            s.status AS sub_status, s.current_period_end AS sub_period_end
     FROM pro_profiles pp
     JOIN users u ON u.id = pp.user_id
     LEFT JOIN subscriptions s ON s.user_id = pp.user_id
     WHERE pp.user_id = ?`,
  ).bind(proId).first<any>()
  if (!row) return false
  if (String(row.account_status || 'active') !== 'active') return false
  if (row.visibility !== 'live') return false
  const name = String(row.business_name || row.full_name || '').trim()
  if (!name) return false
  if (String(row.service_area_zip || '').trim().length < 5) return false
  let cats: unknown = row.categories
  if (typeof cats === 'string') { try { cats = JSON.parse(cats) } catch { cats = [] } }
  if (!Array.isArray(cats) || !cats.length) return false
  if (row.sub_status != null) {
    if (row.sub_status !== 'active' && row.sub_status !== 'trialing') return false
    if (row.sub_period_end && String(row.sub_period_end) <= new Date().toISOString()) return false
  }
  return true
}

/** True when the pair has a real job link (booking, quote, or Quick Job bid) — not just a cold DM. */
export async function usersHaveJobRelationship(db: D1Database, a: string, b: string): Promise<boolean> {
  const booking = await db.prepare(
    `SELECT 1 AS x FROM bookings
     WHERE (homeowner_id = ?1 AND pro_id = ?2) OR (homeowner_id = ?2 AND pro_id = ?1)
     LIMIT 1`,
  ).bind(a, b).first<any>()
  if (booking) return true
  // p454 (audit 59): only a LIVE quote or bid counts. A withdrawn or
  // declined quote used to keep the peer's email/phone/address
  // revealed forever through every caller of this helper (peer card,
  // payment handles, public pro page).
  const quote = await db.prepare(
    `SELECT 1 AS x FROM quotes q JOIN projects p ON p.id = q.project_id
     WHERE ((p.owner_id = ?1 AND q.pro_id = ?2) OR (p.owner_id = ?2 AND q.pro_id = ?1))
       AND q.status IN ('sent', 'accepted')
     LIMIT 1`,
  ).bind(a, b).first<any>()
  if (quote) return true
  const bid = await db.prepare(
    `SELECT 1 AS x FROM quick_job_bids bd JOIN quick_jobs j ON j.id = bd.quick_job_id
     WHERE ((j.owner_id = ?1 AND bd.pro_id = ?2) OR (j.owner_id = ?2 AND bd.pro_id = ?1))
       AND bd.status IN ('sent', 'accepted')
     LIMIT 1`,
  ).bind(a, b).first<any>()
  return !!bid
}

/**
 * Who may start a new conversation with whom.
 * Allows: existing thread, homeowner/realtor → pro, homeowner → realtor,
 * admin, an accepted realtor consult between the pair, or a job
 * relationship.
 */
export async function canStartConversation(
  db: D1Database,
  fromId: string, fromRole: string,
  toId: string, toRole: string,
): Promise<boolean> {
  if (fromRole === 'admin') return true
  if (await usersShareConversation(db, fromId, toId)) return true
  // p454 (audit 60): the cold door to a pro only opens when that pro is
  // actually listed (live, complete, not lapsed). A hidden or unpaid
  // pro can still be reached through an existing thread or job above.
  if ((fromRole === 'homeowner' || fromRole === 'realtor') && toRole === 'pro') {
    return proIsColdContactListed(db, toId)
  }
  // No blanket homeowner->realtor pass: realtors are reached through
  // Requests (an accepted request below), an inquiry, an existing
  // thread, or a job tie — anything else would bypass acceptance.
  // An accepted consult is a real relationship: the realtor must be able
  // to continue it in Messages (and the homeowner to reply in the same
  // single thread). Pending/declined consults do not qualify.
  const consult = await db.prepare(
    `SELECT 1 AS x FROM realtor_consult_requests
     WHERE status = 'accepted'
       AND ((realtor_id = ?1 AND homeowner_id = ?2) OR (realtor_id = ?2 AND homeowner_id = ?1))
     LIMIT 1`,
  ).bind(fromId, toId).first<any>()
  if (consult) return true
  // A realtor inquiry is a real relationship too: the realtor must be able
  // to answer it in Messages (and the person who asked to reply there).
  // p454 (audit 185): the public lead form created a realtor_leads row
  // that this check then treated as a full relationship BOTH ways --
  // a signed-in homeowner could submit the form and immediately
  // message the realtor, skipping Request accept/decline entirely
  // (even after being declined). The lead now opens the door for the
  // REALTOR to answer the inquiry; the homeowner's side still needs an
  // accepted request, an existing thread (checked first, above), or a
  // job relationship (checked below).
  const lead = await db.prepare(
    `SELECT realtor_id, user_id FROM realtor_leads
     WHERE (realtor_id = ?1 AND user_id = ?2) OR (realtor_id = ?2 AND user_id = ?1)
     LIMIT 1`,
  ).bind(fromId, toId).first<any>()
  if (lead && lead.realtor_id === fromId) return true
  return usersHaveJobRelationship(db, fromId, toId)
}

/** True when money already moved between these parties via Messages (blocks a second escrow charge). */
export async function bookingSettledViaChat(
  db: D1Database, homeownerId: string, proId: string,
): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 AS x FROM chat_payments
     WHERE status IN ('captured', 'pending_transfer', 'transferred', 'external')
       AND (
         (from_user_id = ?1 AND to_user_id = ?2) OR
         (from_user_id = ?2 AND to_user_id = ?1)
       )
     LIMIT 1`,
  ).bind(homeownerId, proId).first<any>()
  return !!row
}

/** True when an active booking between the pair already has captured escrow (blocks a second chat charge). */
export async function bookingHasCapturedEscrow(
  db: D1Database, userA: string, userB: string,
): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 AS x FROM bookings bk
     JOIN booking_payments bp ON bp.booking_id = bk.id
     WHERE bp.charge_status = 'captured'
       AND bk.status IN ('confirmed', 'in_progress', 'completed')
       AND (
         (bk.homeowner_id = ?1 AND bk.pro_id = ?2) OR
         (bk.homeowner_id = ?2 AND bk.pro_id = ?1)
       )
     LIMIT 1`,
  ).bind(userA, userB).first<any>()
  return !!row
}

export interface ChatPaymentRow {
  id: string; conversation_id: string | null; from_user_id: string; to_user_id: string
  amount_cents: number; method: string; status: string
  stripe_payment_intent_id: string | null; stripe_transfer_id: string | null
  created_at: string; updated_at: string
}

export async function insertChatPayment(db: D1Database, p: {
  id: string; conversation_id: string | null; from_user_id: string; to_user_id: string
  amount_cents: number; method: string; status: string; stripe_payment_intent_id?: string | null
  kind?: 'send' | 'request'
}): Promise<void> {
  await db.prepare(
    `INSERT INTO chat_payments (id, conversation_id, from_user_id, to_user_id, amount_cents, method, status, stripe_payment_intent_id, kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(p.id, p.conversation_id, p.from_user_id, p.to_user_id, p.amount_cents, p.method,
    p.status, p.stripe_payment_intent_id ?? null, p.kind ?? 'send').run()
}

export async function getChatPayment(db: D1Database, id: string): Promise<ChatPaymentRow | null> {
  return db.prepare('SELECT * FROM chat_payments WHERE id = ?').bind(id).first<ChatPaymentRow>()
}

export async function updateChatPayment(
  db: D1Database, id: string, fields: { status?: string; stripe_transfer_id?: string | null },
): Promise<void> {
  await db.prepare(
    `UPDATE chat_payments SET
       status = COALESCE(?, status),
       stripe_transfer_id = COALESCE(?, stripe_transfer_id),
       updated_at = ?
     WHERE id = ?`,
  ).bind(fields.status ?? null, fields.stripe_transfer_id ?? null, nowIso(), id).run()
}

// Captured debit-card sends whose platform→pro transfer failed; retried by the hourly cron.
export async function listPendingChatTransfers(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare(
    "SELECT id FROM chat_payments WHERE status = 'pending_transfer' LIMIT 50",
  ).all<{ id: string }>()
  return (results ?? []).map((r) => r.id)
}

export async function setUserStripeCustomerId(db: D1Database, userId: string, customerId: string): Promise<void> {
  await db.prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?').bind(customerId, userId).run()
}

// ── Project fan-out (matched pro alerts on project create) ────────────────────

export type ProjectFanoutCandidate = {
  pro_id: string
  lat: number
  lng: number
  radius_mi: number
  categories: string
  avg_rating: number
  rating_count: number
  bio: string
  verified_status: string
  pref_categories: string
  pref_min_budget_cents: number | null
  sub_status: string | null
  sub_period_end: string | null
  recent_quotes: number
}

/** Live, active, geocoded pros with profiles — filtered further by the fan-out matcher. */
export async function listProjectFanoutCandidates(
  db: D1Database, excludeProId?: string,
  projectPoint?: { lat: number; lng: number } | null,
): Promise<ProjectFanoutCandidate[]> {
  // p449 (audit C11/121): geography and blocks are filtered in SQL,
  // BEFORE the 500-row cap -- the cap used to cut an arbitrary first
  // 500 pros nationwide, so a nearby pro past the cut was never even
  // considered, and blocked pros were alerted. The box is the widest
  // legal radius (500 mi); the exact per-pro radius still runs in JS.
  const { results } = await db.prepare(
    `SELECT u.id AS pro_id, u.lat AS lat, u.lng AS lng,
            COALESCE(pp.service_radius_mi, 25) AS radius_mi,
            COALESCE(pp.categories, '[]') AS categories,
            COALESCE(pp.avg_rating, 0) AS avg_rating,
            COALESCE(pp.rating_count, 0) AS rating_count,
            COALESCE(pp.bio, '') AS bio,
            COALESCE(pp.verified_status, '') AS verified_status,
            COALESCE(lp.categories, '[]') AS pref_categories,
            lp.min_budget_cents AS pref_min_budget_cents,
            s.status AS sub_status,
            s.current_period_end AS sub_period_end,
            COALESCE((
              SELECT COUNT(*) FROM quotes q
              WHERE q.pro_id = u.id
                AND q.created_at >= datetime('now', '-90 days')
            ), 0) AS recent_quotes
     FROM users u
     JOIN pro_profiles pp ON pp.user_id = u.id
     LEFT JOIN lead_preferences lp ON lp.pro_id = u.id
     LEFT JOIN subscriptions s ON s.user_id = u.id
     WHERE u.role = 'pro' AND u.status = 'active' AND u.deleted_at IS NULL
       AND u.lat IS NOT NULL AND u.lng IS NOT NULL
       AND COALESCE(pp.visibility, 'hidden') = 'live'
       AND u.id != ?
       AND (? IS NULL OR (u.lat BETWEEN ? - ${'7.5'} AND ? + ${'7.5'} AND (u.lng BETWEEN ? - ${'9.0'} AND ? + ${'9.0'} OR u.lng BETWEEN ? - ${'9.0'} - 360 AND ? + ${'9.0'} - 360 OR u.lng BETWEEN ? - ${'9.0'} + 360 AND ? + ${'9.0'} + 360)))
       AND NOT EXISTS (
         SELECT 1 FROM blocked_users bu
         WHERE (bu.blocker_id = u.id AND bu.blocked_id = ?)
            OR (bu.blocker_id = ? AND bu.blocked_id = u.id)
       )
     LIMIT 500`,
  ).bind(
    excludeProId ?? '',
    projectPoint ? projectPoint.lat : null,
    projectPoint?.lat ?? null, projectPoint?.lat ?? null,
    projectPoint?.lng ?? null, projectPoint?.lng ?? null,
    projectPoint?.lng ?? null, projectPoint?.lng ?? null,
    projectPoint?.lng ?? null, projectPoint?.lng ?? null,
    excludeProId ?? '', excludeProId ?? '',
  ).all<ProjectFanoutCandidate>()
  return results ?? []
}

export async function hasProjectFanout(db: D1Database, projectId: string, proId: string): Promise<boolean> {
  const row = await db.prepare(
    'SELECT 1 AS x FROM project_fanout WHERE project_id = ? AND pro_id = ?',
  ).bind(projectId, proId).first<{ x: number }>()
  return !!row
}

/** Pros already notified for this project (preferred path or prior fan-out). */
export async function listProjectFanoutProIds(db: D1Database, projectId: string): Promise<string[]> {
  const { results } = await db.prepare(
    'SELECT pro_id FROM project_fanout WHERE project_id = ?',
  ).bind(projectId).all<{ pro_id: string }>()
  return (results ?? []).map((r) => r.pro_id)
}

export async function recordProjectFanout(
  db: D1Database, projectId: string, proId: string,
): Promise<boolean> {
  try {
    const r = await db.prepare(
      'INSERT OR IGNORE INTO project_fanout (project_id, pro_id, notified_at) VALUES (?, ?, ?)',
    ).bind(projectId, proId, nowIso()).run()
    return (r.meta?.changes ?? 0) > 0
  } catch {
    return false
  }
}

/** How many project fan-out alerts this pro received since `sinceIso` (cooldown). */
export async function countRecentProjectFanouts(
  db: D1Database, proId: string, sinceIso: string,
): Promise<number> {
  const row = await db.prepare(
    'SELECT COUNT(*) AS n FROM project_fanout WHERE pro_id = ? AND notified_at >= ?',
  ).bind(proId, sinceIso).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

/** Pros who already hit the rolling fan-out cap (single query for matcher). */
export async function listProsAtFanoutCooldown(
  db: D1Database, sinceIso: string, maxInWindow: number,
): Promise<Set<string>> {
  const { results } = await db.prepare(
    `SELECT pro_id FROM project_fanout
     WHERE notified_at >= ?
     GROUP BY pro_id
     HAVING COUNT(*) >= ?`,
  ).bind(sinceIso, maxInWindow).all<{ pro_id: string }>()
  return new Set((results ?? []).map((r) => r.pro_id))
}

// ── Admin staff permissions ───────────────────────────────────────────────────

export const ADMIN_PERMISSION_KEYS = [
  'api_keys', 'users', 'verifications', 'reports', 'subscriptions',
  'plan_prices', 'site_settings', 'services', 'search', 'admins', 'credentials',
  'representatives',
] as const
export type AdminPermission = (typeof ADMIN_PERMISSION_KEYS)[number]

export interface AdminPermissionsRow {
  user_id: string
  title: string
  permissions: string
  is_owner: number
  created_at: string
  updated_at: string
}

/** A non-owner cannot add permission keys to their own staff record. */
export function adminSelfGrantDenied(
  callerId: string,
  targetId: string,
  isOwner: boolean,
  current: readonly string[],
  next: readonly string[],
): boolean {
  if (callerId !== targetId || isOwner) return false
  const have = new Set(current)
  return next.some((key) => !have.has(key))
}

export function sameAdminPermissionSet(left: readonly string[], right: readonly string[]): boolean {
  const norm = (values: readonly string[]) => JSON.stringify(
    [...new Set(values.map(String).filter((p): p is AdminPermission =>
      (ADMIN_PERMISSION_KEYS as readonly string[]).includes(p)))].sort(),
  )
  return norm(left) === norm(right)
}

export function parseAdminPermissions(raw: string | null | undefined): AdminPermission[] {
  try {
    const arr = JSON.parse(raw || '[]')
    if (!Array.isArray(arr)) return []
    return arr.map(String).filter((p): p is AdminPermission =>
      (ADMIN_PERMISSION_KEYS as readonly string[]).includes(p))
  } catch { return [] }
}

export async function getAdminPermissions(
  db: D1Database, userId: string,
): Promise<AdminPermissionsRow | null> {
  return db.prepare('SELECT * FROM admin_permissions WHERE user_id = ?')
    .bind(userId).first<AdminPermissionsRow>()
}

export async function upsertAdminPermissions(
  db: D1Database,
  d: { user_id: string; title: string; permissions: AdminPermission[]; is_owner?: boolean },
): Promise<void> {
  await db.prepare(
    `INSERT INTO admin_permissions (user_id, title, permissions, is_owner, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       title = excluded.title,
       permissions = excluded.permissions,
       is_owner = CASE WHEN admin_permissions.is_owner = 1 THEN 1 ELSE excluded.is_owner END,
       updated_at = excluded.updated_at`,
  ).bind(
    d.user_id,
    d.title || 'Admin',
    JSON.stringify(d.permissions),
    d.is_owner ? 1 : 0,
    nowIso(),
  ).run()
}

/** Permission write matches the JSON this request read. A stale screen changes zero rows. */
export async function updateAdminPermissionsIfUnchanged(
  db: D1Database,
  d: {
    user_id: string
    title: string
    permissions: AdminPermission[]
    expected_permissions_json: string
    is_owner: boolean
  },
): Promise<boolean> {
  const next = JSON.stringify([...d.permissions].sort())
  const res = await db.prepare(
    `INSERT INTO admin_permissions (user_id, title, permissions, is_owner, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       title = excluded.title,
       permissions = excluded.permissions,
       updated_at = excluded.updated_at
     WHERE admin_permissions.permissions = ?
       AND admin_permissions.is_owner = excluded.is_owner`,
  ).bind(
    d.user_id,
    d.title || 'Admin',
    next,
    d.is_owner ? 1 : 0,
    nowIso(),
    d.expected_permissions_json,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function listAdminStaff(db: D1Database): Promise<any[]> {
  const { results } = await db.prepare(
    `SELECT u.id, u.email, u.full_name, u.status, u.twofa_enabled, u.created_at,
            COALESCE(ap.title, 'Admin') AS title,
            COALESCE(ap.permissions, '[]') AS permissions,
            COALESCE(ap.is_owner, 0) AS is_owner
     FROM users u
     LEFT JOIN admin_permissions ap ON ap.user_id = u.id
     WHERE u.role = 'admin' AND u.deleted_at IS NULL
     ORDER BY ap.is_owner DESC, u.created_at ASC`,
  ).all<any>()
  return (results ?? []).map((r) => ({
    ...r,
    twofa_enabled: !!r.twofa_enabled,
    is_owner: !!r.is_owner,
    permissions: parseAdminPermissions(r.permissions),
  }))
}

export async function adminHasPermission(
  db: D1Database, userId: string, perm: AdminPermission,
): Promise<boolean> {
  const row = await getAdminPermissions(db, userId)
  // Missing permissions row → deny (staff must be provisioned via Admins tab).
  if (!row) return false
  if (row.is_owner) return true
  return parseAdminPermissions(row.permissions).includes(perm)
}

/** True when the admin is the owner or has at least one granted permission. */
export async function adminHasAnyPermission(db: D1Database, userId: string): Promise<boolean> {
  const row = await getAdminPermissions(db, userId)
  if (!row) return false
  if (row.is_owner) return true
  return parseAdminPermissions(row.permissions).length > 0
}

// ── Security events + admin analytics ────────────────────────────────────────

export type SecurityEventKind =
  | 'failed_login'
  | 'blocked_login'
  | 'rate_limit'
  | 'bad_2fa'
  | 'locked_2fa'

export async function logSecurityEvent(
  db: D1Database,
  d: {
    kind: SecurityEventKind | string
    ip?: string | null
    email?: string | null
    user_id?: string | null
    path?: string | null
    detail?: string | null
  },
): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO security_events (id, kind, ip, email, user_id, path, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      uuid(),
      String(d.kind).slice(0, 64),
      d.ip ? String(d.ip).slice(0, 128) : null,
      d.email ? String(d.email).trim().toLowerCase().slice(0, 254) : null,
      d.user_id ?? null,
      d.path ? String(d.path).slice(0, 200) : null,
      d.detail ? String(d.detail).slice(0, 500) : null,
    ).run()
  } catch (e) {
    console.error('[security_events] insert failed', e)
  }
}

/** Drop events older than 90 days (called from hourly cron). */
export async function pruneSecurityEvents(db: D1Database, keepDays = 90): Promise<number> {
  const cutoff = new Date(Date.now() - keepDays * 86400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
  const res = await db.prepare('DELETE FROM security_events WHERE created_at < ?').bind(cutoff).run()
  return res.meta?.changes ?? 0
}

export async function recordAnalyticsEvent(
  db: D1Database,
  d: {
    event: string
    path?: string | null
    role?: string | null
    plan?: string | null
    category?: string | null
    props?: Record<string, unknown> | null
  },
): Promise<void> {
  try {
    await db.prepare(
      `INSERT INTO analytics_events (id, event, path, role, plan, category, props_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      uuid(),
      d.event.slice(0, 64),
      d.path ? String(d.path).slice(0, 256) : null,
      d.role ? String(d.role).slice(0, 32) : null,
      d.plan ? String(d.plan).slice(0, 64) : null,
      d.category ? String(d.category).slice(0, 64) : null,
      d.props ? JSON.stringify(d.props).slice(0, 1000) : null,
    ).run()
  } catch (e) {
    console.error('[analytics_events] insert failed', e)
  }
}

export async function pruneAnalyticsEvents(db: D1Database, keepDays = 90): Promise<number> {
  const cutoff = new Date(Date.now() - keepDays * 86400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
  const res = await db.prepare('DELETE FROM analytics_events WHERE created_at < ?').bind(cutoff).run()
  return res.meta?.changes ?? 0
}

function sinceIso(days: number): string {
  return new Date(Date.now() - days * 86400_000).toISOString().replace(/\.\d+Z$/, '.000Z')
}

async function dailyCounts(
  db: D1Database, sql: string, since: string,
): Promise<{ day: string; n: number }[]> {
  const { results } = await db.prepare(sql).bind(since).all<{ day: string; n: number }>()
  return results ?? []
}

/** Rich growth / marketplace analytics for Admin → Analytics. */
export async function adminAnalytics(db: D1Database, days = 30) {
  const windowDays = Math.min(365, Math.max(1, Math.round(days) || 30))
  const since = sinceIso(windowDays)
  const since7 = sinceIso(7)
  const sincePrev = sinceIso(windowDays * 2)

  const [
    signupsByDay,
    projectsByDay,
    quotesByDay,
    bookingsByDay,
    signupsByRole,
    statusBreakdown,
    subsByPlan,
    topCategories,
    contactCount,
    waitlistCount,
    messages7d,
    revenueWindow,
    revenuePrev,
    newUsers,
    newUsersPrev,
    newProjects,
    newProjectsPrev,
    newBookings,
    newBookingsPrev,
  ] = await Promise.all([
    dailyCounts(db,
      `SELECT substr(created_at,1,10) AS day, COUNT(*) AS n FROM users
       WHERE deleted_at IS NULL AND created_at >= ? AND role != 'admin'
       GROUP BY day ORDER BY day ASC`, since),
    dailyCounts(db,
      `SELECT substr(created_at,1,10) AS day, COUNT(*) AS n FROM projects
       WHERE created_at >= ? GROUP BY day ORDER BY day ASC`, since),
    dailyCounts(db,
      `SELECT substr(created_at,1,10) AS day, COUNT(*) AS n FROM quotes
       WHERE created_at >= ? GROUP BY day ORDER BY day ASC`, since),
    dailyCounts(db,
      `SELECT substr(created_at,1,10) AS day, COUNT(*) AS n FROM bookings
       WHERE created_at >= ? AND status NOT IN ('cancelled')
       GROUP BY day ORDER BY day ASC`, since),
    db.prepare(
      `SELECT role, COUNT(*) AS n FROM users
       WHERE deleted_at IS NULL AND created_at >= ? AND role != 'admin'
       GROUP BY role ORDER BY n DESC`,
    ).bind(since).all<{ role: string; n: number }>(),
    db.prepare(
      `SELECT status, COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND role != 'admin'
       GROUP BY status`,
    ).all<{ status: string; n: number }>(),
    db.prepare(
      `SELECT plan, status, COUNT(*) AS n FROM subscriptions
       WHERE status IN ('active','trialing','past_due','canceled')
       GROUP BY plan, status ORDER BY n DESC`,
    ).all<{ plan: string; status: string; n: number }>(),
    db.prepare(
      `SELECT LOWER(TRIM(category)) AS category, COUNT(*) AS n FROM projects
       WHERE created_at >= ? AND TRIM(COALESCE(category,'')) != ''
       GROUP BY category ORDER BY n DESC LIMIT 12`,
    ).bind(since).all<{ category: string; n: number }>(),
    scalar(db, `SELECT COUNT(*) n FROM contact_submissions WHERE created_at >= ?`, since),
    scalar(db, `SELECT COUNT(*) n FROM waitlist_entries WHERE created_at >= ?`, since),
    scalar(db, `SELECT COUNT(*) n FROM messages WHERE created_at >= ?`, since7),
    scalar(db, REVENUE_SELECT_SQL + ' AND created_at >= ?' + REVENUE_GROUP_SQL, since),
    scalar(db, REVENUE_SELECT_SQL + ' AND created_at >= ? AND created_at < ?' + REVENUE_GROUP_SQL, sincePrev, since),
    scalar(db,
      `SELECT COUNT(*) n FROM users WHERE deleted_at IS NULL AND role != 'admin' AND created_at >= ?`, since),
    scalar(db,
      `SELECT COUNT(*) n FROM users
       WHERE deleted_at IS NULL AND role != 'admin' AND created_at >= ? AND created_at < ?`,
      sincePrev, since),
    scalar(db, `SELECT COUNT(*) n FROM projects WHERE created_at >= ?`, since),
    scalar(db, `SELECT COUNT(*) n FROM projects WHERE created_at >= ? AND created_at < ?`, sincePrev, since),
    scalar(db,
      `SELECT COUNT(*) n FROM bookings WHERE created_at >= ? AND status NOT IN ('cancelled')`, since),
    scalar(db,
      `SELECT COUNT(*) n FROM bookings
       WHERE created_at >= ? AND created_at < ? AND status NOT IN ('cancelled')`, sincePrev, since),
  ])

  const marketplace = await adminMarketplaceHealth(db)
  const funnelEvents = await db.prepare(
    `SELECT event, COUNT(*) AS n FROM analytics_events
     WHERE created_at >= ? AND event != 'page_view'
     GROUP BY event ORDER BY n DESC LIMIT 20`,
  ).bind(since).all<{ event: string; n: number }>()
  const pageViews = await scalar(db,
    `SELECT COUNT(*) n FROM analytics_events WHERE created_at >= ? AND event = 'page_view'`, since)
  const pct = (cur: number, prev: number) =>
    prev <= 0 ? (cur > 0 ? 100 : 0) : Math.round(((cur - prev) / prev) * 1000) / 10

  return {
    window_days: windowDays,
    totals: {
      new_users: newUsers,
      new_users_prev: newUsersPrev,
      new_users_delta_pct: pct(newUsers, newUsersPrev),
      new_projects: newProjects,
      new_projects_prev: newProjectsPrev,
      new_projects_delta_pct: pct(newProjects, newProjectsPrev),
      new_bookings: newBookings,
      new_bookings_prev: newBookingsPrev,
      new_bookings_delta_pct: pct(newBookings, newBookingsPrev),
      revenue_cents: revenueWindow,
      revenue_prev_cents: revenuePrev,
      revenue_delta_pct: pct(revenueWindow, revenuePrev),
      contact_submissions: contactCount,
      waitlist_entries: waitlistCount,
      messages_7d: messages7d,
      page_views: pageViews,
    },
    series: {
      signups_by_day: signupsByDay,
      projects_by_day: projectsByDay,
      quotes_by_day: quotesByDay,
      bookings_by_day: bookingsByDay,
    },
    breakdowns: {
      signups_by_role: signupsByRole.results ?? [],
      user_status: statusBreakdown.results ?? [],
      subscriptions: subsByPlan.results ?? [],
      top_categories: topCategories.results ?? [],
      funnel_events: funnelEvents.results ?? [],
    },
    marketplace,
  }
}

/** Attack / breach signal dashboard for Admin → Site Health. */
export async function adminSiteHealth(db: D1Database) {
  const since1h = sinceIso(1 / 24)
  const since24h = sinceIso(1)
  const since7d = sinceIso(7)

  const countKind = (kind: string, since: string) =>
    scalar(db, `SELECT COUNT(*) n FROM security_events WHERE kind = ? AND created_at >= ?`, kind, since)

  const [
    failed1h, failed24h, failed7d,
    rate1h, rate24h, rate7d,
    bad2fa24h, locked2fa24h, blocked24h,
    activeSessions, bannedUsers, suspendedUsers,
    openReports, pendingVerify,
    adminActions7d,
  ] = await Promise.all([
    countKind('failed_login', since1h),
    countKind('failed_login', since24h),
    countKind('failed_login', since7d),
    countKind('rate_limit', since1h),
    countKind('rate_limit', since24h),
    countKind('rate_limit', since7d),
    countKind('bad_2fa', since24h),
    countKind('locked_2fa', since24h),
    countKind('blocked_login', since24h),
    scalar(db, `SELECT COUNT(*) n FROM sessions WHERE expires_at >= ?`, nowIso()),
    scalar(db, `SELECT COUNT(*) n FROM users WHERE status='banned' AND deleted_at IS NULL`),
    scalar(db, `SELECT COUNT(*) n FROM users WHERE status='suspended' AND deleted_at IS NULL`),
    scalar(db, `SELECT COUNT(*) n FROM reports WHERE status='open'`),
    scalar(db, `SELECT COUNT(*) n FROM pro_verifications WHERE status='pending'`),
    scalar(db, `SELECT COUNT(*) n FROM admin_actions WHERE created_at >= ?`, since7d),
  ])

  const topIps = await db.prepare(
    `SELECT ip, COUNT(*) AS n,
            SUM(CASE WHEN kind='failed_login' THEN 1 ELSE 0 END) AS failed_logins,
            SUM(CASE WHEN kind='rate_limit' THEN 1 ELSE 0 END) AS rate_limits,
            MAX(created_at) AS last_seen
     FROM security_events
     WHERE created_at >= ? AND ip IS NOT NULL AND ip != ''
     GROUP BY ip
     ORDER BY n DESC
     LIMIT 15`,
  ).bind(since24h).all<{
    ip: string; n: number; failed_logins: number; rate_limits: number; last_seen: string
  }>()

  const topEmails = await db.prepare(
    `SELECT email, COUNT(*) AS n, MAX(created_at) AS last_seen
     FROM security_events
     WHERE created_at >= ? AND kind='failed_login' AND email IS NOT NULL AND email != ''
     GROUP BY email
     ORDER BY n DESC
     LIMIT 15`,
  ).bind(since24h).all<{ email: string; n: number; last_seen: string }>()

  const recentEvents = await db.prepare(
    `SELECT id, kind, ip, email, path, detail, created_at
     FROM security_events ORDER BY created_at DESC LIMIT 50`,
  ).all<any>()

  const recentAdminActions = await db.prepare(
    `SELECT a.id, a.action, a.target_type, a.target_id, a.reason, a.created_at,
            u.email AS admin_email, u.full_name AS admin_name
     FROM admin_actions a
     LEFT JOIN users u ON u.id = a.admin_id
     ORDER BY a.created_at DESC LIMIT 40`,
  ).all<any>()

  const hotIp = (topIps.results ?? [])[0]
  let threat: 'ok' | 'watch' | 'elevated' | 'critical' = 'ok'
  let threat_summary = 'No unusual attack patterns in the last hour.'
  if (failed1h >= 50 || (hotIp && hotIp.failed_logins >= 30) || rate1h >= 40) {
    threat = 'critical'
    threat_summary = 'Likely brute-force or abuse in progress — review top IPs and consider blocking at Cloudflare.'
  } else if (failed1h >= 15 || rate1h >= 10 || bad2fa24h >= 25) {
    threat = 'elevated'
    threat_summary = 'Elevated failed logins or rate limits. Watch closely and ban abusive accounts if needed.'
  } else if (failed24h >= 10 || rate24h >= 5 || locked2fa24h >= 3) {
    threat = 'watch'
    threat_summary = 'Some failed attempts in the last day. Normal noise is fine; spikes deserve a look.'
  }

  return {
    threat_level: threat,
    threat_summary,
    windows: {
      failed_login_1h: failed1h,
      failed_login_24h: failed24h,
      failed_login_7d: failed7d,
      rate_limit_1h: rate1h,
      rate_limit_24h: rate24h,
      rate_limit_7d: rate7d,
      bad_2fa_24h: bad2fa24h,
      locked_2fa_24h: locked2fa24h,
      blocked_login_24h: blocked24h,
    },
    posture: {
      active_sessions: activeSessions,
      banned_users: bannedUsers,
      suspended_users: suspendedUsers,
      open_reports: openReports,
      pending_verifications: pendingVerify,
      admin_actions_7d: adminActions7d,
    },
    top_ips: topIps.results ?? [],
    top_failed_emails: topEmails.results ?? [],
    recent_events: recentEvents.results ?? [],
    recent_admin_actions: recentAdminActions.results ?? [],
  }
}

export async function upsertPushDevice(
  db: D1Database,
  userId: string,
  token: string,
  platform: 'ios' | 'android' | 'web',
): Promise<void> {
  if (!token) return
  const now = nowIso()
  // Unique on (user_id, token) only, so two separate statements can interleave and
  // leave this install on two accounts. One batch commits the claim together.
  // Other tokens for this account are not in the delete.
  await db.batch([
    db.prepare('DELETE FROM push_devices WHERE token = ? AND user_id != ?').bind(token, userId),
    db.prepare(
      `INSERT INTO push_devices (id, user_id, token, platform, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, token) DO UPDATE SET platform = excluded.platform, updated_at = excluded.updated_at`,
    ).bind(uuid(), userId, token, platform, now, now),
  ])
}

export async function listPushTokensForUser(db: D1Database, userId: string): Promise<string[]> {
  const rows = await db.prepare('SELECT token FROM push_devices WHERE user_id = ?').bind(userId).all<{ token: string }>()
  return (rows.results ?? []).map((r) => r.token)
}

export async function deletePushDevice(db: D1Database, userId: string, token: string): Promise<void> {
  await db.prepare('DELETE FROM push_devices WHERE user_id = ? AND token = ?').bind(userId, token).run()
}

export async function deletePushToken(db: D1Database, token: string): Promise<void> {
  await db.prepare('DELETE FROM push_devices WHERE token = ?').bind(token).run()
}

// ── Push delivery log (Step 12, Q8 / WP-019) ────────────────────────────────

export async function insertPushLog(
  db: D1Database,
  row: {
    id: string
    notificationId?: string | null
    userId: string
    tokenSuffix?: string | null
    ticketId?: string | null
    ticketStatus: string
    error?: string | null
    createdAt: string
  },
): Promise<void> {
  await db.prepare(
    'INSERT INTO push_log (id, notification_id, user_id, token_suffix, ticket_id, ticket_status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(row.id, row.notificationId ?? null, row.userId, row.tokenSuffix ?? null, row.ticketId ?? null, row.ticketStatus, row.error ?? null, row.createdAt)
    .run()
}

export async function listPushLogPendingReceipts(db: D1Database, limit: number): Promise<any[]> {
  const rows = await db
    .prepare(
      "SELECT id, ticket_id, token_suffix FROM push_log WHERE ticket_id IS NOT NULL AND receipt_status IS NULL AND created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 minutes') ORDER BY created_at ASC LIMIT ?",
    )
    .bind(limit)
    .all<any>()
  return rows.results ?? []
}

export async function updatePushLogReceipt(db: D1Database, id: string, status: string, error: string | null): Promise<void> {
  await db
    .prepare("UPDATE push_log SET receipt_status = ?, receipt_error = ?, receipt_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
    .bind(status, error, id)
    .run()
}

export async function expirePushLogReceipts(db: D1Database): Promise<void> {
  await db
    .prepare(
      "UPDATE push_log SET receipt_status = 'expired' WHERE ticket_id IS NOT NULL AND receipt_status IS NULL AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')",
    )
    .bind()
    .run()
}

export async function deletePushTokensBySuffix(db: D1Database, suffix: string): Promise<void> {
  if (!suffix) return
  await db.prepare('DELETE FROM push_devices WHERE substr(token, -?) = ?').bind(suffix.length, suffix).run()
}

export async function listPushLog(db: D1Database, limit: number): Promise<any[]> {
  const rows = await db
    .prepare('SELECT id, notification_id, user_id, token_suffix, ticket_id, ticket_status, error, receipt_status, receipt_error, receipt_checked_at, created_at FROM push_log ORDER BY created_at DESC LIMIT ?')
    .bind(limit)
    .all<any>()
  return rows.results ?? []
}

// ── Junk It (mobile junk-removal marketplace) ─────────────────────────────────

export async function createJunkItRequest(
  db: D1Database,
  data: {
    owner_id: string
    description: string
    photo_keys: string[]
    address: string | null
    lat: number | null
    lng: number | null
    access: string | null
    stairs: 0 | 1 | 2 | 3
    heavy: 0 | 1
    quantity: string | null
    pickup_zip: string | null
    urgency: string | null
    id?: string
  },
): Promise<JunkItRequestRow> {
  const id = data.id ?? uuid()
  const created = nowIso()
  const expires = expiresAtFrom(created)
  await db.prepare(
    `INSERT INTO junk_it_requests
       (id, owner_id, status, description, photo_keys, address, lat, lng, access, stairs, heavy, quantity, pickup_zip, urgency, created_at, updated_at, expires_at)
     VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, data.owner_id, data.description, JSON.stringify(data.photo_keys),
    data.address, data.lat, data.lng, data.access, data.stairs, data.heavy, data.quantity,
    data.pickup_zip, data.urgency,
    created, created, expires,
  ).run()
  const row = await getJunkItById(db, id)
  if (!row) throw new Error('createJunkItRequest: not found after insert')
  return row
}

export async function getJunkItById(db: D1Database, id: string): Promise<JunkItRequestRow | null> {
  return db.prepare('SELECT * FROM junk_it_requests WHERE id = ?').bind(id).first<JunkItRequestRow>()
}

export async function listJunkItByOwner(db: D1Database, ownerId: string): Promise<JunkItRequestRow[]> {
  const { results } = await db.prepare(
    'SELECT * FROM junk_it_requests WHERE owner_id = ? ORDER BY created_at DESC LIMIT 200',
  ).bind(ownerId).all<JunkItRequestRow>()
  return results ?? []
}

export async function listJunkItByPro(db: D1Database, proId: string): Promise<JunkItRequestRow[]> {
  const { results } = await db.prepare(
    `SELECT * FROM junk_it_requests
     WHERE pro_id = ? AND status IN ('accepted','completed')
     ORDER BY COALESCE(accepted_at, created_at) DESC LIMIT 200`,
  ).bind(proId).all<JunkItRequestRow>()
  return results ?? []
}

export async function listAvailableJunkIt(
  db: D1Database,
  now: string,
  bbox?: { minLat: number; maxLat: number; minLng: number; maxLng: number },
): Promise<JunkItRequestRow[]> {
  const where = ["status = 'active'", 'expires_at > ?']
  const args: unknown[] = [now]
  if (bbox) {
    // p449 (audit C31/142): no coordinates = distance cannot be proven,
    // so the row fails an active radius filter instead of passing it.
    where.push('(lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?)')
    args.push(bbox.minLat, bbox.maxLat, bbox.minLng, bbox.maxLng)
  }
  const { results } = await db.prepare(
    `SELECT * FROM junk_it_requests WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`,
  ).bind(...args).all<JunkItRequestRow>()
  return results ?? []
}

// ---- Junk It pro board preferences (Phase 2) ----
// Junk-It-only search settings. Kept apart from pro_profiles on purpose:
// service_radius_mi is shared with Leads, so the Junk It board never writes it.

export async function getJunkItProPreferences(
  db: D1Database, userId: string,
): Promise<JunkItProPreferencesRow | null> {
  return db.prepare('SELECT * FROM junk_it_pro_preferences WHERE user_id = ?')
    .bind(userId).first<JunkItProPreferencesRow>()
}

export async function upsertJunkItProPreferences(
  db: D1Database, userId: string,
  prefs: { search_zip: string | null; radius_mi: number | null; sort: string; lat: number | null; lng: number | null },
): Promise<void> {
  await db.prepare(
    `INSERT INTO junk_it_pro_preferences (user_id, search_zip, radius_mi, sort, lat, lng, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       search_zip = excluded.search_zip,
       radius_mi = excluded.radius_mi,
       sort = excluded.sort,
       lat = excluded.lat,
       lng = excluded.lng,
       updated_at = excluded.updated_at`,
  ).bind(userId, prefs.search_zip, prefs.radius_mi, prefs.sort, prefs.lat, prefs.lng, nowIso()).run()
}

export type EffectiveJunkItPrefs = {
  search_zip: string | null
  radius_mi: number | null
  sort: 'nearest' | 'newest'
  lat: number | null
  lng: number | null
}

const JUNK_IT_RADIUS_CHOICES = [10, 25, 50, 100]

/** The pro's saved Junk It board settings, or the seeded defaults when they
 *  have never saved any: search ZIP from their service area, radius from
 *  their service radius (snapped to a board choice, else 25), sort Nearest. */
export async function getEffectiveJunkItPrefs(
  db: D1Database, userId: string,
): Promise<EffectiveJunkItPrefs> {
  const row = await getJunkItProPreferences(db, userId)
  if (row) {
    return {
      search_zip: row.search_zip,
      radius_mi: row.radius_mi,
      sort: row.sort === 'newest' ? 'newest' : 'nearest',
      lat: row.lat,
      lng: row.lng,
    }
  }
  const profile = await getProProfile(db, userId)
  const seedRadius = profile?.service_radius_mi != null && JUNK_IT_RADIUS_CHOICES.includes(profile.service_radius_mi)
    ? profile.service_radius_mi
    : 25
  return {
    search_zip: profile?.service_area_zip ?? null,
    radius_mi: seedRadius,
    sort: 'nearest',
    lat: null,
    lng: null,
  }
}

export interface JunkItFanoutCandidate {
  pro_id: string
  categories: string
  sub_status: string | null
  sub_period_end: string | null
}

/** Live pros with a public profile — the Junk It alert fan-out (Phase 3)
 *  filters further by trade, alert preference, and Junk It board radius. */
export async function listJunkItFanoutCandidates(
  db: D1Database, excludeUserId: string,
): Promise<JunkItFanoutCandidate[]> {
  const { results } = await db.prepare(
    `SELECT u.id AS pro_id,
            COALESCE(pp.categories, '[]') AS categories,
            s.status AS sub_status,
            s.current_period_end AS sub_period_end
     FROM users u
     JOIN pro_profiles pp ON pp.user_id = u.id
     LEFT JOIN subscriptions s ON s.user_id = u.id
     WHERE u.role = 'pro' AND u.status = 'active' AND u.deleted_at IS NULL
       AND COALESCE(pp.visibility, 'hidden') = 'live'
       AND u.id != ?
     LIMIT 500`,
  ).bind(excludeUserId).all<JunkItFanoutCandidate>()
  return results ?? []
}

/** Record one Junk It alert receipt; false when the pro was already alerted
 *  for this request (the primary key is the duplicate guard). */
export async function recordJunkItFanout(
  db: D1Database, requestId: string, proId: string,
): Promise<boolean> {
  try {
    const r = await db.prepare(
      'INSERT OR IGNORE INTO junk_it_fanout (request_id, pro_id, notified_at) VALUES (?, ?, ?)',
    ).bind(requestId, proId, nowIso()).run()
    return (r.meta?.changes ?? 0) > 0
  } catch {
    return false
  }
}

/** Pros already alerted for this request. */
export async function listJunkItFanoutProIds(db: D1Database, requestId: string): Promise<string[]> {
  const { results } = await db.prepare(
    'SELECT pro_id FROM junk_it_fanout WHERE request_id = ?',
  ).bind(requestId).all<{ pro_id: string }>()
  return (results ?? []).map((r) => r.pro_id)
}

/** Pros who already hit the rolling Junk It alert cap (single query). */
export async function listProsAtJunkItFanoutCooldown(
  db: D1Database, sinceIso: string, maxInWindow: number,
): Promise<Set<string>> {
  const { results } = await db.prepare(
    `SELECT pro_id FROM junk_it_fanout
     WHERE notified_at >= ?
     GROUP BY pro_id
     HAVING COUNT(*) >= ?`,
  ).bind(sinceIso, maxInWindow).all<{ pro_id: string }>()
  return new Set((results ?? []).map((r) => r.pro_id))
}

/** Every request id this pro has bid on (any bid state) — the board's
 *  radius filter must never hide a job the pro already took part in. */
export async function listJunkItBidRequestIds(db: D1Database, proId: string): Promise<string[]> {
  const { results } = await db.prepare(
    'SELECT junk_it_id FROM junk_it_bids WHERE pro_id = ?',
  ).bind(proId).all<{ junk_it_id: string }>()
  return (results ?? []).map((r) => r.junk_it_id)
}

export type JunkItInterestRow = {
  id: string
  junk_it_id: string
  pro_id: string
  conversation_id: string | null
  created_at: string
  full_name?: string | null
  avatar_key?: string | null
  business_name?: string | null
  logo_key?: string | null
  avg_rating?: number | null
  rating_count?: number | null
}

/** Records a pro's interest once. Returns true when this call created it. */
export async function addJunkItInterest(
  db: D1Database, junkItId: string, proId: string, conversationId: string | null,
): Promise<boolean> {
  const res = await db.prepare(
    `INSERT OR IGNORE INTO junk_it_interests (id, junk_it_id, pro_id, conversation_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(uuid(), junkItId, proId, conversationId, nowIso()).run()
  return (res.meta?.changes ?? 0) === 1
}

export async function getJunkItInterest(
  db: D1Database, junkItId: string, proId: string,
): Promise<JunkItInterestRow | null> {
  return db.prepare('SELECT * FROM junk_it_interests WHERE junk_it_id = ? AND pro_id = ?')
    .bind(junkItId, proId).first<JunkItInterestRow>()
}

/** Interested pros for the owner's decision, earliest first. */
export async function listJunkItInterests(db: D1Database, junkItId: string): Promise<JunkItInterestRow[]> {
  const { results } = await db.prepare(
    `SELECT i.*, u.full_name, u.avatar_key, p.business_name, p.logo_key, p.avg_rating, p.rating_count
     FROM junk_it_interests i
     JOIN users u ON u.id = i.pro_id
     LEFT JOIN pro_profiles p ON p.user_id = i.pro_id
     WHERE i.junk_it_id = ?
     ORDER BY i.created_at ASC LIMIT 100`,
  ).bind(junkItId).all<JunkItInterestRow>()
  return results ?? []
}

export async function countJunkItInterests(db: D1Database, junkItId: string): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM junk_it_interests WHERE junk_it_id = ?')
    .bind(junkItId).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

/** Atomic claim: ACTIVE + not past expires_at → ACCEPTED for this pro. Winner has meta.changes === 1. */
export type JunkItBidRow = {
  id: string
  junk_it_id: string
  pro_id: string
  amount_cents: number
  availability: string | null
  note: string
  conversation_id: string | null
  status: string
  created_at: string
  updated_at: string
  full_name?: string | null
  avatar_key?: string | null
  business_name?: string | null
  logo_key?: string | null
  avg_rating?: number | null
  rating_count?: number | null
}

export async function getJunkItBid(
  db: D1Database, junkItId: string, proId: string,
): Promise<JunkItBidRow | null> {
  return db.prepare('SELECT * FROM junk_it_bids WHERE junk_it_id = ? AND pro_id = ?')
    .bind(junkItId, proId).first<JunkItBidRow>()
}

/**
 * Insert a pro's bid, or revise it in place when they already bid on this
 * request (one row per pro per request). Returns whether this call created it.
 * p362: both writes are conditional on the request still being active and
 * unexpired, and a revision only ever touches an ACTIVE bid — a bid closed
 * by an acceptance (or a request accepted/expired after the route's read)
 * can never be revised back to life or have its locked price changed.
 * Null means the bid or request is no longer live.
 */
export async function upsertJunkItBid(
  db: D1Database,
  data: {
    junk_it_id: string
    pro_id: string
    amount_cents: number
    availability: string | null
    note: string
    conversation_id: string | null
  },
): Promise<{ bid: JunkItBidRow; created: boolean } | null> {
  const now = nowIso()
  const liveRequest = `EXISTS (
    SELECT 1 FROM junk_it_requests
    WHERE id = ? AND status = 'active' AND expires_at > ?
  )`
  const revise = async (bidId: string): Promise<{ bid: JunkItBidRow; created: boolean } | null> => {
    const res = await db.prepare(
      `UPDATE junk_it_bids
       SET amount_cents = ?, availability = ?, note = ?,
           conversation_id = COALESCE(?, conversation_id), updated_at = ?
       WHERE id = ? AND status = 'active' AND ${liveRequest}`,
    ).bind(
      data.amount_cents, data.availability, data.note, data.conversation_id, now,
      bidId, data.junk_it_id, now,
    ).run()
    if ((res.meta?.changes ?? 0) !== 1) return null
    const bid = await getJunkItBid(db, data.junk_it_id, data.pro_id)
    return bid ? { bid, created: false } : null
  }
  const existing = await getJunkItBid(db, data.junk_it_id, data.pro_id)
  if (existing) return revise(existing.id)
  const id = uuid()
  const res = await db.prepare(
    `INSERT INTO junk_it_bids (id, junk_it_id, pro_id, amount_cents, availability, note, conversation_id, status, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?
     WHERE ${liveRequest}
       AND NOT EXISTS (SELECT 1 FROM junk_it_bids WHERE junk_it_id = ? AND pro_id = ?)`,
  ).bind(
    id, data.junk_it_id, data.pro_id, data.amount_cents, data.availability, data.note,
    data.conversation_id, now, now, data.junk_it_id, now, data.junk_it_id, data.pro_id,
  ).run()
  if ((res.meta?.changes ?? 0) !== 1) {
    // Either the request closed under us, or the same pro's first bid
    // landed first — that row is a normal revision, not an error.
    const raced = await getJunkItBid(db, data.junk_it_id, data.pro_id)
    return raced ? revise(raced.id) : null
  }
  const bid = await getJunkItBid(db, data.junk_it_id, data.pro_id)
  if (!bid) throw new Error('upsertJunkItBid: not found after insert')
  return { bid, created: true }
}

/** All active bids on a request for the homeowner's comparison, lowest price first. */
export async function listJunkItBids(db: D1Database, junkItId: string): Promise<JunkItBidRow[]> {
  const { results } = await db.prepare(
    `SELECT b.*, u.full_name, u.avatar_key, p.business_name, p.logo_key, p.avg_rating, p.rating_count
     FROM junk_it_bids b
     JOIN users u ON u.id = b.pro_id
     LEFT JOIN pro_profiles p ON p.user_id = b.pro_id
     WHERE b.junk_it_id = ? AND b.status = 'active'
     ORDER BY b.amount_cents ASC, b.created_at ASC LIMIT 100`,
  ).bind(junkItId).all<JunkItBidRow>()
  return results ?? []
}

export async function countJunkItBids(db: D1Database, junkItId: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM junk_it_bids WHERE junk_it_id = ? AND status = 'active'")
    .bind(junkItId).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

/** A pro's own bids across a set of requests (feed cards) — never other pros' bids. */
export async function listJunkItBidsByProForRequests(
  db: D1Database, proId: string, requestIds: string[],
): Promise<JunkItBidRow[]> {
  if (!requestIds.length) return []
  const marks = requestIds.map(() => '?').join(', ')
  const { results } = await db.prepare(
    `SELECT * FROM junk_it_bids WHERE pro_id = ? AND junk_it_id IN (${marks})`,
  ).bind(proId, ...requestIds).all<JunkItBidRow>()
  return results ?? []
}

export async function acceptJunkItTx(
  db: D1Database, id: string, proId: string, agreedPriceCents: number | null = null, now = nowIso(),
  // p362: what the caller actually read, checked in the claim itself.
  // Choosing a bid only claims while that bid is still active at the read
  // price; accepting a counteroffer only claims while the offer is still
  // pending. A revision/decline landing between read and claim fails the
  // claim instead of locking a price nobody agreed to.
  opts: { expectedBidAmountCents?: number | null; pendingOfferId?: string | null } = {},
): Promise<JunkItRequestRow | null> {
  const expectedBid = opts.expectedBidAmountCents ?? null
  const offerId = opts.pendingOfferId ?? null
  const res = await db.prepare(
    `UPDATE junk_it_requests
     SET status = 'accepted', pro_id = ?, accepted_at = ?, updated_at = ?, agreed_price_cents = ?
     WHERE id = ? AND status = 'active' AND expires_at > ?
       AND (? IS NULL OR EXISTS (
         SELECT 1 FROM junk_it_bids
         WHERE junk_it_id = ? AND pro_id = ? AND status = 'active' AND amount_cents = ?
       ))
       AND (? IS NULL OR EXISTS (
         SELECT 1 FROM junk_it_offers
         WHERE id = ? AND junk_it_id = ? AND status = 'pending'
       ))`,
  ).bind(
    proId, now, now, agreedPriceCents, id, now,
    expectedBid, id, proId, expectedBid,
    offerId, offerId, id,
  ).run()
  if ((res.meta?.changes ?? 0) !== 1) return null
  return getJunkItById(db, id)
}

export interface JunkItOfferRow {
  id: string
  junk_it_id: string
  conversation_id: string
  from_user_id: string
  amount_cents: number
  kind: string
  status: string
  created_at: string
  updated_at: string
}

export async function createJunkItOffer(
  db: D1Database,
  input: { junk_it_id: string; conversation_id: string; from_user_id: string; amount_cents: number; kind: string },
): Promise<JunkItOfferRow> {
  const id = crypto.randomUUID()
  const now = nowIso()
  // p449 (audit C32/143): the insert itself re-checks the request --
  // an offer can no longer land on a job accepted or cancelled between
  // the route's read and this write, and a second pending offer for
  // the same chat + job cannot race past the supersede step.
  const res = await db.prepare(
    `INSERT INTO junk_it_offers (id, junk_it_id, conversation_id, from_user_id, amount_cents, kind, status, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ?
     WHERE EXISTS (
       SELECT 1 FROM junk_it_requests
       WHERE id = ? AND status IN ('active', 'accepted')
     )
       AND NOT EXISTS (
         SELECT 1 FROM junk_it_offers
         WHERE junk_it_id = ? AND conversation_id = ? AND status = 'pending'
       )`,
  ).bind(id, input.junk_it_id, input.conversation_id, input.from_user_id, input.amount_cents, input.kind, now, now,
    input.junk_it_id, input.junk_it_id, input.conversation_id).run()
  if (Number(res.meta?.changes ?? 0) !== 1) return null as unknown as JunkItOfferRow
  const row = await getJunkItOffer(db, id)
  return row!
}

export async function getJunkItOffer(db: D1Database, id: string): Promise<JunkItOfferRow | null> {
  return db.prepare('SELECT * FROM junk_it_offers WHERE id = ?').bind(id).first<JunkItOfferRow>()
}

export async function listJunkItOffers(
  db: D1Database, conversationId: string, junkItId?: string,
): Promise<JunkItOfferRow[]> {
  const { results } = junkItId
    ? await db.prepare(
      'SELECT * FROM junk_it_offers WHERE conversation_id = ? AND junk_it_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 100',
    ).bind(conversationId, junkItId).all<JunkItOfferRow>()
    : await db.prepare(
      'SELECT * FROM junk_it_offers WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 100',
    ).bind(conversationId).all<JunkItOfferRow>()
  return results ?? []
}

/** Conditional pending → answered flip; false when someone else answered first. */
export async function setJunkItOfferStatus(db: D1Database, id: string, status: string): Promise<boolean> {
  const res = await db.prepare(
    "UPDATE junk_it_offers SET status = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
  ).bind(status, nowIso(), id).run()
  return (res.meta?.changes ?? 0) === 1
}

/** One live offer per (chat, job): a pair may negotiate two jobs in the
 *  one thread they share, and neither may supersede the other. */
export async function supersedePendingJunkItOffers(
  db: D1Database, conversationId: string, exceptId?: string, junkItId?: string,
): Promise<void> {
  const job = junkItId ? ' AND junk_it_id = ?' : ''
  const args: unknown[] = junkItId ? [junkItId] : []
  if (exceptId) {
    await db.prepare(
      `UPDATE junk_it_offers SET status = 'superseded', updated_at = ? WHERE conversation_id = ?${job} AND status = 'pending' AND id != ?`,
    ).bind(nowIso(), conversationId, ...args, exceptId).run()
  } else {
    await db.prepare(
      `UPDATE junk_it_offers SET status = 'superseded', updated_at = ? WHERE conversation_id = ?${job} AND status = 'pending'`,
    ).bind(nowIso(), conversationId, ...args).run()
  }
}

export async function supersedePendingJunkItOffersForRequest(
  db: D1Database, junkItId: string, exceptId?: string,
): Promise<void> {
  if (exceptId) {
    await db.prepare(
      "UPDATE junk_it_offers SET status = 'superseded', updated_at = ? WHERE junk_it_id = ? AND status = 'pending' AND id != ?",
    ).bind(nowIso(), junkItId, exceptId).run()
  } else {
    await db.prepare(
      "UPDATE junk_it_offers SET status = 'superseded', updated_at = ? WHERE junk_it_id = ? AND status = 'pending'",
    ).bind(nowIso(), junkItId).run()
  }
}

/** Which Junk It negotiation a chat belongs to. With junkItId, that exact
 *  job's link (a pair shares one thread across jobs); without it, the
 *  latest, for older clients. */
export async function findJunkItByConversation(
  db: D1Database, conversationId: string, junkItId?: string,
): Promise<{ junk_it_id: string; pro_id: string } | null> {
  const scope = junkItId ? ' AND junk_it_id = ?' : ''
  const args = junkItId ? [conversationId, junkItId] : [conversationId]
  const bid = await db.prepare(
    `SELECT junk_it_id, pro_id FROM junk_it_bids WHERE conversation_id = ?${scope} ORDER BY created_at DESC LIMIT 1`,
  ).bind(...args).first<{ junk_it_id: string; pro_id: string }>()
  if (bid) return bid
  return db.prepare(
    `SELECT junk_it_id, pro_id FROM junk_it_interests WHERE conversation_id = ?${scope} ORDER BY created_at DESC LIMIT 1`,
  ).bind(...args).first<{ junk_it_id: string; pro_id: string }>()
}

/** Every Junk It job linked to a chat, newest first (client job picker). */
export async function listJunkItIdsByConversation(db: D1Database, conversationId: string): Promise<string[]> {
  const { results } = await db.prepare(
    `SELECT junk_it_id, MAX(created_at) AS at FROM (
       SELECT junk_it_id, created_at FROM junk_it_bids WHERE conversation_id = ?
       UNION ALL SELECT junk_it_id, created_at FROM junk_it_interests WHERE conversation_id = ?
     ) GROUP BY junk_it_id ORDER BY at DESC LIMIT 20`,
  ).bind(conversationId, conversationId).all<{ junk_it_id: string }>()
  return (results ?? []).map((r) => r.junk_it_id)
}

/** Claim an expired source for exactly one repost. */
export async function claimJunkItRepost(db: D1Database, id: string, ownerId: string, newId: string): Promise<boolean> {
  const r = await db.prepare(
    'UPDATE junk_it_requests SET reposted_to_id = ? WHERE id = ? AND owner_id = ? AND reposted_to_id IS NULL',
  ).bind(newId, id, ownerId).run()
  return (r.meta?.changes ?? 0) === 1
}

export async function acceptJunkItBidRow(db: D1Database, junkItId: string, proId: string): Promise<void> {
  await db.prepare(
    "UPDATE junk_it_bids SET status = 'accepted', updated_at = ? WHERE junk_it_id = ? AND pro_id = ? AND status = 'active'",
  ).bind(nowIso(), junkItId, proId).run()
}

export async function closeOtherJunkItBids(db: D1Database, junkItId: string, winnerProId: string): Promise<void> {
  await db.prepare(
    "UPDATE junk_it_bids SET status = 'closed', updated_at = ? WHERE junk_it_id = ? AND pro_id != ? AND status = 'active'",
  ).bind(nowIso(), junkItId, winnerProId).run()
}

/** The ONLY way an agreed price moves after acceptance (homeowner-approved raise). */
export async function updateJunkItAgreedPrice(
  db: D1Database, id: string, agreedPriceCents: number,
): Promise<boolean> {
  const res = await db.prepare(
    "UPDATE junk_it_requests SET agreed_price_cents = ?, updated_at = ? WHERE id = ? AND status = 'accepted'",
  ).bind(agreedPriceCents, nowIso(), id).run()
  return (res.meta?.changes ?? 0) === 1
}

export async function cancelJunkItTx(
  db: D1Database, id: string, actorId: string, now = nowIso(),
  opts: { admin?: boolean } = {},
): Promise<JunkItRequestRow | null> {
  // p449 (audit C5/115): THE one Junk It cancel path. It cancels an
  // active OR accepted request and its live booking in the same batch,
  // so an accepted job can never be left stuck 'accepted' with the
  // address still revealed. Caller must be the owner, the assigned
  // pro, or an admin.
  const before = await getJunkItById(db, id)
  if (!before) return null
  if (!opts.admin && before.owner_id !== actorId && before.pro_id !== actorId) return null
  if (before.status !== 'active' && before.status !== 'accepted') return null
  const res = await db.batch([
    db.prepare(
      `UPDATE junk_it_requests
       SET status = 'cancelled', cancelled_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('active', 'accepted')`,
    ).bind(now, now, id),
    db.prepare(
      `UPDATE bookings SET status = 'cancelled',
         cancel_reason = 'Junk It request cancelled', updated_at = ?
       WHERE junk_it_id = ? AND status IN ('confirmed', 'in_progress')`,
    ).bind(now, id),
    db.prepare(
      `UPDATE junk_it_bids SET status = 'closed', updated_at = ?
       WHERE junk_it_id = ? AND status = 'active'`,
    ).bind(now, id),
    db.prepare(
      `UPDATE junk_it_offers SET status = 'declined', updated_at = ?
       WHERE junk_it_id = ? AND status = 'pending'`,
    ).bind(now, id),
  ])
  if (Number(res[0]?.meta?.changes ?? 0) !== 1) return null
  return getJunkItById(db, id)
}

/** #115: every Junk It job a ban must release — the jobs the banned
 *  Pro had accepted, plus any live requests the banned person owns —
 *  each run through the ONE cancel path (cancelJunkItTx, admin mode),
 *  so the request, its booking, bids, and offers all close together
 *  and the address stops being revealed. Returns the cancelled rows
 *  so the caller can notify the other party. */
export async function releaseJunkItJobsForBan(
  db: D1Database, userId: string, now = nowIso(),
): Promise<JunkItRequestRow[]> {
  const { results } = await db.prepare(
    `SELECT * FROM junk_it_requests
     WHERE (pro_id = ? AND status = 'accepted')
        OR (owner_id = ? AND status IN ('active', 'accepted'))`,
  ).bind(userId, userId).all<JunkItRequestRow>()
  const released: JunkItRequestRow[] = []
  for (const row of results ?? []) {
    const cancelled = await cancelJunkItTx(db, row.id, userId, now, { admin: true })
    if (cancelled) released.push(cancelled)
  }
  return released
}

/** Pros with a live stake in a Junk It request (bidders + interested),
 *  for cancellation notices. */
export async function listJunkItStakeholderProIds(db: D1Database, junkItId: string): Promise<string[]> {
  const { results } = await db.prepare(
    `SELECT pro_id FROM junk_it_bids WHERE junk_it_id = ?
     UNION SELECT pro_id FROM junk_it_interests WHERE junk_it_id = ?`,
  ).bind(junkItId, junkItId).all<{ pro_id: string }>()
  return [...new Set((results ?? []).map((r) => r.pro_id))]
}

export async function completeJunkItTx(
  db: D1Database, id: string, actorId: string, now = nowIso(),
): Promise<JunkItRequestRow | null> {
  const res = await db.prepare(
    `UPDATE junk_it_requests
     SET status = 'completed', completed_at = ?, updated_at = ?
     WHERE id = ? AND status = 'accepted' AND (owner_id = ? OR pro_id = ?)`,
  ).bind(now, now, id, actorId, actorId).run()
  if ((res.meta?.changes ?? 0) !== 1) return null
  return getJunkItById(db, id)
}

/** The booking created when a Junk It request is accepted, if one exists. */
export async function getJunkItBooking(
  db: D1Database, junkItId: string,
): Promise<BookingRow | null> {
  return db.prepare(
    'SELECT * FROM bookings WHERE junk_it_id = ? ORDER BY created_at ASC LIMIT 1',
  ).bind(junkItId).first<BookingRow>()
}

/**
 * Create the booking for an accepted Junk It request (Phase 4). Called by
 * the accept paths in the route layer — never inside acceptJunkItTx, whose
 * atomic claim stays free of side effects. Idempotent: a request that
 * already has a booking returns it. source_id is the winning bid id, or
 * the request id itself for a bid-less (interest-only) acceptance.
 */
export async function createJunkItBooking(
  db: D1Database, junkItId: string, homeownerId: string, proId: string,
  bidId: string | null, amountCents: number | null,
): Promise<BookingRow | null> {
  const existing = await getJunkItBooking(db, junkItId)
  if (existing) return existing
  const bookingId = uuid()
  await db.prepare(
    `INSERT INTO bookings (id, source_type, source_id, junk_it_id, homeowner_id, pro_id, amount_cents, scheduled_at)
     VALUES (?, 'junk_it', ?, ?, ?, ?, ?, NULL)`,
  ).bind(bookingId, bidId ?? junkItId, junkItId, homeownerId, proId, amountCents).run()
  return getBookingById(db, bookingId)
}

/** Keep the booking's amount in step with the locked agreed price. */
export async function updateJunkItBookingAmount(
  db: D1Database, junkItId: string, amountCents: number,
): Promise<void> {
  await db.prepare(
    `UPDATE bookings SET amount_cents = ?, updated_at = ?
     WHERE junk_it_id = ? AND status IN ('confirmed', 'in_progress')`,
  ).bind(amountCents, nowIso(), junkItId).run()
}

/**
 * Complete the booking behind a Junk It request when the request itself is
 * completed from the Junk It screens. Returns the booking only when this
 * call made the transition, so the caller can send review prompts once.
 */
export async function completeJunkItBooking(
  db: D1Database, junkItId: string,
): Promise<BookingRow | null> {
  const now = nowIso()
  const res = await db.prepare(
    `UPDATE bookings SET status = 'completed', completed_at = ?,
       updated_at = ?
     WHERE junk_it_id = ? AND status IN ('confirmed', 'in_progress')
       AND pro_marked_done_at IS NOT NULL`,
  ).bind(now, now, junkItId).run()
  if ((res.meta?.changes ?? 0) !== 1) return null
  return getJunkItBooking(db, junkItId)
}

/** Flip ACTIVE → EXPIRED when expires_at has passed. Returns rows that actually changed. */
/** #256: requests expired per hourly run, the longest-overdue first. */
export const JUNK_IT_EXPIRE_LIMIT = 200

export async function expireDueJunkItRequests(
  db: D1Database, now = nowIso(),
): Promise<{ id: string; owner_id: string }[]> {
  // The UPDATE below is already the claim (WHERE status = 'active'); #256
  // only bounds the read.
  const { results } = await db.prepare(
    `SELECT id, owner_id FROM junk_it_requests WHERE status = 'active' AND expires_at <= ?
     ORDER BY expires_at ASC LIMIT ?`,
  ).bind(now, JUNK_IT_EXPIRE_LIMIT).all<{ id: string; owner_id: string }>()
  const expired: { id: string; owner_id: string }[] = []
  for (const row of results ?? []) {
    const res = await db.prepare(
      `UPDATE junk_it_requests SET status = 'expired', updated_at = ?
       WHERE id = ? AND status = 'active'`,
    ).bind(now, row.id).run()
    if ((res.meta?.changes ?? 0) === 1) expired.push(row)
  }
  return expired
}

// ════════════════════════════════════════════════════════════════════════════
// Representative referrals + commissions
// ════════════════════════════════════════════════════════════════════════════

export interface RepresentativeRow {
  user_id: string
  referral_code: string
  status: 'active' | 'disabled'
  stripe_connect_account_id: string | null
  stripe_connect_onboarded_at: string | null
  bank_account_last4?: string | null
  payouts_enabled?: number | null
  created_at: string
  updated_at: string
}

export async function getRepresentativeByUserId(
  db: D1Database, userId: string,
): Promise<RepresentativeRow | null> {
  return db.prepare('SELECT * FROM representatives WHERE user_id = ?')
    .bind(userId).first<RepresentativeRow>()
}

export async function getRepresentativeByCode(
  db: D1Database, raw: string,
): Promise<(RepresentativeRow & { full_name: string; email: string; user_status: string }) | null> {
  const code = raw.trim().toUpperCase()
  if (!code) return null
  return db.prepare(
    `SELECT r.*, u.full_name, u.email, u.status AS user_status
     FROM representatives r
     JOIN users u ON u.id = r.user_id
     WHERE r.referral_code = ? AND u.deleted_at IS NULL`,
  ).bind(code).first<RepresentativeRow & { full_name: string; email: string; user_status: string }>()
}

export async function insertRepresentative(
  db: D1Database, userId: string, referralCode: string,
): Promise<void> {
  await db.prepare(
    `INSERT INTO representatives (user_id, referral_code, status, updated_at)
     VALUES (?, ?, 'active', ?)`,
  ).bind(userId, referralCode, nowIso()).run()
}

export async function uniqueRepresentativeCode(db: D1Database, generate: () => string): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const code = generate()
    const taken = await db.prepare('SELECT 1 FROM representatives WHERE referral_code = ?').bind(code).first()
    if (!taken) return code
  }
  return `${generate()}${uuid().slice(0, 4).toUpperCase()}`
}

export async function setRepresentativeStatus(
  db: D1Database, userId: string, status: 'active' | 'disabled',
): Promise<void> {
  await db.prepare('UPDATE representatives SET status = ?, updated_at = ? WHERE user_id = ?')
    .bind(status, nowIso(), userId).run()
}

export type AffiliateStatusChange = 'missing' | 'conflict' | 'not_suspended' | 'changed'

// Affiliate privileges are controlled by the PORTAL status alone (Phase 1
// follow-up). Disabling stops earning and withdrawing for any portal owner —
// homeowner, pro, realtor, or legacy representative — and never suspends the
// person's regular WorkinPros account. Account moderation lives elsewhere.
export async function disableRepresentativeIfActive(
  db: D1Database, userId: string,
): Promise<AffiliateStatusChange> {
  const rep = await getRepresentativeByUserId(db, userId)
  if (!rep) return 'missing'
  const updated = await db.prepare(
    `UPDATE representatives SET status = 'disabled', updated_at = ? WHERE user_id = ? AND status = 'active'`,
  ).bind(nowIso(), userId).run()
  if ((updated.meta?.changes ?? 0) < 1) return 'conflict'
  return 'changed'
}

// Reactivate a disabled portal. The account itself is never changed: a
// suspended account stays suspended (and the earning gate keeps it from
// earning until moderation reinstates it), and a banned account cannot be
// reactivated into the program at all.
export async function enableRepresentativeIfDisabled(
  db: D1Database, userId: string,
): Promise<AffiliateStatusChange> {
  const rep = await getRepresentativeByUserId(db, userId)
  if (!rep) return 'missing'
  const user = await getUserById(db, userId)
  if (!user || user.deleted_at) return 'missing'
  if (user.status === 'banned') return 'not_suspended'
  const updated = await db.prepare(
    `UPDATE representatives SET status = 'active', updated_at = ?
     WHERE user_id = ? AND status = 'disabled'`,
  ).bind(nowIso(), userId).run()
  if ((updated.meta?.changes ?? 0) < 1) return 'conflict'
  return 'changed'
}

export async function setRepresentativeConnectAccount(
  db: D1Database, userId: string, accountId: string, onboarded: boolean,
  opts?: { bankLast4?: string | null },
): Promise<void> {
  const last4 = opts && 'bankLast4' in opts
    ? (opts.bankLast4 && /^\d{4}$/.test(opts.bankLast4) ? opts.bankLast4 : null)
    : undefined
  if (last4 !== undefined) {
    await db.prepare(
      `UPDATE representatives
       SET stripe_connect_account_id = ?,
           stripe_connect_onboarded_at = ?,
           bank_account_last4 = ?,
           updated_at = ?
       WHERE user_id = ?`,
    ).bind(accountId, onboarded ? nowIso() : null, last4, nowIso(), userId).run()
    return
  }
  await db.prepare(
    `UPDATE representatives
     SET stripe_connect_account_id = ?,
         stripe_connect_onboarded_at = ?,
         updated_at = ?
     WHERE user_id = ?`,
  ).bind(accountId, onboarded ? nowIso() : null, nowIso(), userId).run()
}

export async function attributeSignupToRepresentative(
  db: D1Database,
  d: { representativeId: string; userId: string; referralCode: string; role: Role },
): Promise<boolean> {
  if (d.role === 'admin' || d.role === 'representative') return false
  const existing = await db.prepare(
    'SELECT referred_by_representative_id FROM users WHERE id = ?',
  ).bind(d.userId).first<{ referred_by_representative_id: string | null }>()
  if (existing?.referred_by_representative_id) return false
  await db.prepare(
    'UPDATE users SET referred_by_representative_id = ?, updated_at = ? WHERE id = ? AND referred_by_representative_id IS NULL',
  ).bind(d.representativeId, nowIso(), d.userId).run()
  try {
    await db.prepare(
      `INSERT INTO representative_referrals (id, representative_id, referred_user_id, referral_code, referred_role)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(uuid(), d.representativeId, d.userId, d.referralCode, d.role).run()
  } catch {
    return true
  }
  return true
}

export type AttributionResult =
  | { ok: true; previous: string | null }
  | { ok: false; reason: 'missing' | 'not_customer' | 'conflict' }

/** Reattribute only a customer, pro, or realtor. An admin or affiliate id is not a referral. */
export async function adminSetUserRepresentative(
  db: D1Database, userId: string, representativeId: string | null,
): Promise<AttributionResult> {
  const user = await getUserById(db, userId)
  if (!user) return { ok: false, reason: 'missing' }
  if (user.role !== 'homeowner' && user.role !== 'pro' && user.role !== 'realtor') {
    return { ok: false, reason: 'not_customer' }
  }
  const previous = user.referred_by_representative_id ?? null
  // One transaction: the user snapshot, the referral delete, and the replacement
  // insert. Separate statements let a second winner insert while the first row
  // is still there (UNIQUE) or leave the user and referral pointing apart.
  // A new affiliate must still be an active representative when the write runs.
  const rep = representativeId ? await getRepresentativeByUserId(db, representativeId) : null
  const statements = [
    db.prepare(
      `UPDATE users SET referred_by_representative_id = ?, updated_at = ?
       WHERE id = ? AND role IN ('homeowner','pro','realtor') AND deleted_at IS NULL
         AND ((? IS NULL AND referred_by_representative_id IS NULL) OR referred_by_representative_id = ?)
         AND (
           ? IS NULL
           OR EXISTS (
             SELECT 1 FROM representatives r
             JOIN users ru ON ru.id = r.user_id
             WHERE r.user_id = ?
               AND r.status = 'active'
               AND ru.status = 'active'
               AND ru.deleted_at IS NULL
           )
         )`,
    ).bind(representativeId, nowIso(), userId, previous, previous, representativeId, representativeId),
    db.prepare(
      `DELETE FROM representative_referrals
       WHERE referred_user_id = ?
         AND EXISTS (
           SELECT 1 FROM users
           WHERE id = ?
             AND ((? IS NULL AND referred_by_representative_id IS NULL) OR referred_by_representative_id = ?)
         )`,
    ).bind(userId, userId, representativeId, representativeId),
  ]
  if (representativeId && rep) {
    statements.push(db.prepare(
      `INSERT INTO representative_referrals (id, representative_id, referred_user_id, referral_code, referred_role)
       SELECT ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM users WHERE id = ? AND referred_by_representative_id = ?
       )
       AND NOT EXISTS (
         SELECT 1 FROM representative_referrals WHERE referred_user_id = ?
       )`,
    ).bind(uuid(), representativeId, userId, rep.referral_code, user.role, userId, representativeId, userId))
  }
  const applied = await db.batch(statements)
  if (Number(applied[0]?.meta?.changes ?? 0) < 1) {
    const again = await getUserById(db, userId)
    if (!again) return { ok: false, reason: 'missing' }
    if (again.role !== 'homeowner' && again.role !== 'pro' && again.role !== 'realtor') {
      return { ok: false, reason: 'not_customer' }
    }
    return { ok: false, reason: 'conflict' }
  }
  return { ok: true, previous }
}

export async function getCommissionByInvoice(
  db: D1Database, invoiceId: string,
): Promise<any | null> {
  return db.prepare('SELECT * FROM representative_commissions WHERE stripe_invoice_id = ?')
    .bind(invoiceId).first<any>()
}

export async function listCommissionsByInvoicePrefix(
  db: D1Database, prefix: string,
): Promise<any[]> {
  const id = String(prefix || '').trim()
  if (!id) return []
  const { results } = await db.prepare(
    'SELECT * FROM representative_commissions WHERE stripe_invoice_id = ? OR stripe_invoice_id LIKE ?',
  ).bind(id, id + '#m%').all<any>()
  return results ?? []
}

/** Every commission stored against one PaymentIntent. The caller decides ambiguity. */
export async function listCommissionsByPaymentIntent(
  db: D1Database, paymentIntentId: string,
): Promise<any[]> {
  const id = String(paymentIntentId || '').trim()
  if (!id) return []
  const { results } = await db.prepare(
    'SELECT * FROM representative_commissions WHERE stripe_payment_intent_id = ?',
  ).bind(id).all<any>()
  return results ?? []
}

export async function insertCommission(
  db: D1Database,
  d: {
    representativeId: string
    serviceProviderId: string
    stripeInvoiceId: string
    stripePaymentIntentId?: string | null
    amountCents: number
    platformAmountCents: number
    status: string
    billingPeriodStart?: string | null
    billingPeriodEnd?: string | null
    stripeTransferId?: string | null
    paidAt?: string | null
    failedReason?: string | null
    releaseAt?: string | null
    holdDays?: number | null
    paymentAt?: string | null
  },
): Promise<string | null> {
  const id = uuid()
  const paymentAt = d.paymentAt ?? nowIso()
  const holdDays = d.holdDays ?? AFFILIATE_HOLD_DAYS
  const releaseAt = d.releaseAt ?? (
    d.status === 'pending' ? commissionReleaseAt(paymentAt, holdDays) : null
  )
  try {
    await db.prepare(
      `INSERT INTO representative_commissions (
         id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
         stripe_transfer_id, amount_cents, platform_amount_cents, status,
         billing_period_start, billing_period_end, failed_reason, paid_at,
         release_at, hold_days, payment_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id, d.representativeId, d.serviceProviderId, d.stripeInvoiceId, d.stripePaymentIntentId ?? null,
      d.stripeTransferId ?? null, d.amountCents, d.platformAmountCents, d.status,
      d.billingPeriodStart ?? null, d.billingPeriodEnd ?? null, d.failedReason ?? null, d.paidAt ?? null,
      releaseAt, holdDays, paymentAt,
    ).run()
  } catch {
    return null
  }
  try {
    await insertLedgerEvent(db, {
      action: 'commission_created',
      representativeId: d.representativeId,
      commissionId: id,
      amountCents: d.amountCents,
      idempotencyKey: `comm-create:${d.stripeInvoiceId}`,
      detail: `status=${d.status} release_at=${releaseAt}`,
    })
  } catch {
    /* commission row is canonical; event is an audit trail */
  }
  return id
}

/** Amount edit wins only when the cents the admin read are still the stored cents. */
export async function adjustCommissionAmountIfUnchanged(
  db: D1Database, id: string, amountCents: number, expectedAmountCents: number,
): Promise<boolean> {
  const res = await db.prepare(
    "UPDATE representative_commissions SET amount_cents = ? WHERE id = ? AND amount_cents = ? AND status IN ('pending','available','failed')",
  ).bind(amountCents, id, expectedAmountCents).run()
  return (res.meta?.changes ?? 0) > 0
}

/** One reverse wins. A row that is already reversed or canceled is left unchanged. */
export async function claimCommissionReversed(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE representative_commissions
     SET status = 'reversed', reversed_at = ?
     WHERE id = ? AND status NOT IN ('reversed', 'canceled')`,
  ).bind(nowIso(), id).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function getRepresentativeCommission(db: D1Database, id: string): Promise<any | null> {
  if (!id) return null
  return db.prepare('SELECT * FROM representative_commissions WHERE id = ?').bind(id).first<any>()
}

/**
 * Reverse only if this write still sees no started Transfer.
 * SQLite/D1 runs the UPDATE and its payout subquery as one write, so a concurrent
 * submitted_at / stripe_transfer_id commit makes this change zero rows.
 * A paid commission is never reversed here.
 */
export async function claimCommissionReversedBeforeTransfer(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE representative_commissions
     SET status = 'reversed', reversed_at = ?
     WHERE id = ?
       AND status NOT IN ('reversed', 'canceled', 'paid')
       AND NOT EXISTS (
         SELECT 1 FROM representative_payouts
         WHERE representative_payouts.id = representative_commissions.payout_id
           AND (
             (submitted_at IS NOT NULL AND submitted_at != '')
             OR (stripe_transfer_id IS NOT NULL AND stripe_transfer_id != '')
           )
       )`,
  ).bind(nowIso(), id).run()
  return (res.meta?.changes ?? 0) > 0
}

/**
 * Mark the payout as having started a Transfer only while every linked commission
 * is still unreversed and at least one is processing. Loses to a refund that
 * already committed a reversal.
 */
export async function beginPayoutTransfer(
  db: D1Database,
  payoutId: string,
  representativeId: string,
  submittedAt: string,
  amount?: { amount_cents: number; commission_count: number },
): Promise<number> {
  const sets = ['submitted_at = ?']
  const args: unknown[] = [submittedAt]
  if (amount) {
    sets.push('amount_cents = ?', 'commission_count = ?')
    args.push(amount.amount_cents, amount.commission_count)
  }
  args.push(payoutId, representativeId, 'processing')
  const res = await db.prepare(
    `UPDATE representative_payouts
     SET ${sets.join(', ')}
     WHERE id = ? AND representative_id = ? AND status = ?
       AND NOT EXISTS (
         SELECT 1 FROM representative_commissions
         WHERE payout_id = representative_payouts.id
           AND status = 'reversed'
       )
       AND EXISTS (
         SELECT 1 FROM representative_commissions
         WHERE payout_id = representative_payouts.id
           AND status = 'processing'
       )`,
  ).bind(...args).run()
  return res.meta?.changes ?? 0
}

export async function updateCommission(
  db: D1Database,
  id: string,
  fields: Partial<{
    status: string
    stripe_transfer_id: string | null
    stripe_transfer_reversal_id: string | null
    paid_at: string | null
    reversed_at: string | null
    failed_reason: string | null
    amount_cents: number
    platform_amount_cents: number
    available_at: string | null
    release_at: string | null
    payout_id: string | null
  }>,
): Promise<void> {
  const sets: string[] = []
  const args: unknown[] = []
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    sets.push(`${k} = ?`)
    args.push(v)
  }
  if (!sets.length) return
  args.push(id)
  await db.prepare(`UPDATE representative_commissions SET ${sets.join(', ')} WHERE id = ?`).bind(...args).run()
}

export async function insertLedgerEvent(
  db: D1Database,
  d: {
    action: string
    representativeId?: string | null
    commissionId?: string | null
    payoutId?: string | null
    actorId?: string | null
    amountCents?: number
    idempotencyKey: string
    detail?: string | null
  },
): Promise<boolean> {
  try {
    await db.prepare(
      `INSERT INTO representative_ledger_events (
         id, action, representative_id, commission_id, payout_id, actor_id,
         detail, amount_cents, idempotency_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      uuid(), d.action, d.representativeId ?? null, d.commissionId ?? null,
      d.payoutId ?? null, d.actorId ?? null, d.detail ?? null,
      d.amountCents ?? 0, d.idempotencyKey,
    ).run()
    return true
  } catch (e: any) {
    if (String(e?.message ?? '').includes('UNIQUE')) return false
    throw e
  }
}

/** #256: commissions released per hourly run (all representatives). */
export const DUE_COMMISSIONS_LIMIT = 500

export async function listDuePendingCommissions(
  db: D1Database, nowIsoValue: string, representativeId?: string,
) {
  if (representativeId) {
    const { results } = await db.prepare(
      `SELECT * FROM representative_commissions
       WHERE representative_id = ?
         AND status = 'pending'
         AND frozen_at IS NULL
         AND release_at IS NOT NULL
         AND release_at <= ?
       ORDER BY release_at ASC`,
    ).bind(representativeId, nowIsoValue).all<any>()
    return results ?? []
  }
  // #256: the hourly (all-representatives) path is bounded, oldest hold
  // first; the next run picks up the rest. The single-representative path
  // above stays whole: a withdraw must see every commission it may pay.
  const { results } = await db.prepare(
    `SELECT * FROM representative_commissions
     WHERE status = 'pending'
       AND frozen_at IS NULL
       AND release_at IS NOT NULL
       AND release_at <= ?
     ORDER BY release_at ASC
     LIMIT ?`,
  ).bind(nowIsoValue, DUE_COMMISSIONS_LIMIT).all<any>()
  return results ?? []
}

/** Representatives due the monthly automatic payout: active, payouts enabled,
 *  and at least `minCents` in AVAILABLE commissions (30-day hold released). */
/** #256: representatives paid per auto-payout run, longest-waiting first.
 *  The monthly payout runs on two hourly passes (US day 1, hours 0 and 1);
 *  a paid representative drops out of the second pass, so up to twice
 *  this many are paid each month. */
export const AUTO_PAYOUT_LIMIT = 200

export async function listRepresentativesDueAutoPayout(
  db: D1Database, minCents: number, limit = AUTO_PAYOUT_LIMIT,
): Promise<{ user_id: string; available_cents: number }[]> {
  const { results } = await db.prepare(
    `SELECT r.user_id AS user_id, SUM(c.amount_cents) AS available_cents
     FROM representatives r
     JOIN representative_commissions c
       ON c.representative_id = r.user_id AND c.status = 'available'
     WHERE r.status = 'active' AND COALESCE(r.payouts_enabled, 1) = 1
     GROUP BY r.user_id
     HAVING SUM(c.amount_cents) >= ?
     ORDER BY MIN(COALESCE(c.available_at, c.created_at)) ASC, r.user_id ASC
     LIMIT ?`,
  ).bind(minCents, limit).all<any>()
  return results ?? []
}

export async function markCommissionAvailable(
  db: D1Database, id: string, availableAt: string,
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE representative_commissions
     SET status = 'available', available_at = ?
     WHERE id = ? AND status = 'pending' AND frozen_at IS NULL AND release_at IS NOT NULL AND release_at <= ?`,
  ).bind(availableAt, id, availableAt).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function insertRepresentativeAudit(
  db: D1Database,
  d: {
    adminId: string
    action: string
    reason: string
    representativeId?: string | null
    referredUserId?: string | null
    commissionId?: string | null
    previousValue?: string | null
    newValue?: string | null
  },
): Promise<void> {
  await db.prepare(
    `INSERT INTO representative_audit_log (
       id, admin_id, action, representative_id, referred_user_id, commission_id,
       previous_value, new_value, reason
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    uuid(), d.adminId, d.action, d.representativeId ?? null, d.referredUserId ?? null,
    d.commissionId ?? null, d.previousValue ?? null, d.newValue ?? null, d.reason,
  ).run()
}

export async function listRepresentativeReferrals(db: D1Database, representativeId: string) {
  const { results } = await db.prepare(
    `SELECT rr.id, rr.referred_user_id, rr.referred_role, rr.referral_code, rr.created_at,
            u.full_name, u.email, u.status AS user_status,
            s.status AS subscription_status, s.plan, s.stripe_subscription_id, s.stripe_customer_id
     FROM representative_referrals rr
     JOIN users u ON u.id = rr.referred_user_id
     LEFT JOIN subscriptions s ON s.user_id = u.id
     WHERE rr.representative_id = ?
     ORDER BY rr.created_at DESC`,
  ).bind(representativeId).all<any>()
  return results ?? []
}

export async function representativeCommissionTotals(db: D1Database, representativeId: string, nowIsoValue: string = nowIso()) {
  const row = await db.prepare(
    `SELECT
        COALESCE(SUM(CASE
          WHEN status = 'pending' AND frozen_at IS NULL AND (release_at IS NULL OR release_at > ?) THEN amount_cents
          ELSE 0 END), 0) AS pending_cents,
        COALESCE(SUM(CASE
          WHEN frozen_at IS NULL AND (status = 'available'
            OR (status = 'pending' AND release_at IS NOT NULL AND release_at <= ?))
          THEN amount_cents ELSE 0 END), 0) AS available_cents,
        COALESCE(SUM(CASE
          WHEN frozen_at IS NOT NULL AND status IN ('pending', 'available')
          THEN amount_cents ELSE 0 END), 0) AS frozen_cents,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_cents ELSE 0 END), 0) AS paid_cents,
        COALESCE(SUM(CASE WHEN status = 'paid' AND paid_at >= ? THEN amount_cents ELSE 0 END), 0) AS month_cents,
        COALESCE(SUM(CASE WHEN status = 'failed' THEN amount_cents ELSE 0 END), 0) AS failed_cents,
        COALESCE(SUM(CASE WHEN status IN ('reversed','canceled') THEN amount_cents ELSE 0 END), 0) AS reversed_cents,
        COALESCE(SUM(CASE WHEN status = 'processing' THEN amount_cents ELSE 0 END), 0) AS processing_cents,
        COALESCE(SUM(CASE WHEN status NOT IN ('reversed','canceled')
            AND (billing_period_start IS NULL OR billing_period_start <= ?) THEN amount_cents ELSE 0 END), 0) AS earned_cents
     FROM representative_commissions
     WHERE representative_id = ?`,
  ).bind(nowIsoValue, nowIsoValue, monthStartIso(), nowIsoValue, representativeId).first<any>()
  return {
    pending_cents: Number(row?.pending_cents || 0),
    available_cents: Number(row?.available_cents || 0),
    paid_cents: Number(row?.paid_cents || 0),
    month_cents: Number(row?.month_cents || 0),
    failed_cents: Number(row?.failed_cents || 0),
    reversed_cents: Number(row?.reversed_cents || 0),
    processing_cents: Number(row?.processing_cents || 0),
    frozen_cents: Number(row?.frozen_cents || 0),
    earned_cents: Number(row?.earned_cents || 0),
    lifetime_cents: Number(row?.paid_cents || 0),
  }
}

function monthStartIso(): string {
  const d = new Date()
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString().replace(/\.\d+Z$/, '.000Z')
}

export async function listRepresentativeCommissions(db: D1Database, representativeId: string, limit = 200) {
  const { results } = await db.prepare(
    `SELECT c.*, u.full_name AS provider_name, u.email AS provider_email
     FROM representative_commissions c
     JOIN users u ON u.id = c.service_provider_id
     WHERE c.representative_id = ?
     ORDER BY c.created_at DESC
     LIMIT ?`,
  ).bind(representativeId, limit).all<any>()
  return results ?? []
}

export type RepresentativePayoutRow = {
  id: string
  representative_id: string
  amount_cents: number
  commission_count: number
  status: string
  period_key: string
  stripe_transfer_id: string | null
  destination_account_id: string | null
  failure_reason: string | null
  retry_count: number
  created_at: string
  submitted_at: string | null
  paid_at: string | null
}

export async function getProcessingPayoutForRepresentative(
  db: D1Database, representativeId: string,
): Promise<RepresentativePayoutRow | null> {
  return db.prepare(
    `SELECT * FROM representative_payouts
     WHERE representative_id = ? AND status = 'processing'
     ORDER BY created_at ASC
     LIMIT 1`,
  ).bind(representativeId).first<RepresentativePayoutRow>()
}

export async function getRepresentativePayout(
  db: D1Database, payoutId: string, representativeId?: string,
): Promise<RepresentativePayoutRow | null> {
  if (representativeId) {
    return db.prepare(
      `SELECT * FROM representative_payouts WHERE id = ? AND representative_id = ? LIMIT 1`,
    ).bind(payoutId, representativeId).first<RepresentativePayoutRow>()
  }
  return db.prepare(
    `SELECT * FROM representative_payouts WHERE id = ? LIMIT 1`,
  ).bind(payoutId).first<RepresentativePayoutRow>()
}

/** #243: stamp the payout's destination the first time a send is about
 *  to move money. A no-op once stamped — the first stamp is the freeze:
 *  a resumed payout must pay the account it started with. */
export async function stampPayoutDestinationIfUnset(
  db: D1Database, payoutId: string, representativeId: string, accountId: string,
): Promise<void> {
  await db.prepare(
    `UPDATE representative_payouts
     SET destination_account_id = ?
     WHERE id = ? AND representative_id = ?
       AND (destination_account_id IS NULL OR destination_account_id = '')`,
  ).bind(accountId, payoutId, representativeId).run()
}

export async function getRepresentativePayoutByTransferId(
  db: D1Database, transferId: string,
): Promise<RepresentativePayoutRow | null> {
  if (!transferId) return null
  return db.prepare(
    `SELECT * FROM representative_payouts WHERE stripe_transfer_id = ? LIMIT 1`,
  ).bind(transferId).first<RepresentativePayoutRow>()
}

export async function insertManualPayout(
  db: D1Database,
  d: { representativeId: string; amountCents: number; commissionCount: number },
): Promise<string> {
  const id = uuid()
  const now = nowIso()
  await db.prepare(
    `INSERT INTO representative_payouts (
       id, representative_id, amount_cents, commission_count, status, period_key,
       retry_count, created_at, submitted_at
     ) VALUES (?, ?, ?, ?, 'processing', ?, 0, ?, ?)`,
  ).bind(id, d.representativeId, d.amountCents, d.commissionCount, `manual:${id}`, now, null).run()
  return id
}

export async function listCommissionsForPayout(
  db: D1Database, representativeId: string, payoutId: string,
) {
  const { results } = await db.prepare(
    `SELECT * FROM representative_commissions
     WHERE representative_id = ? AND payout_id = ?
     ORDER BY created_at ASC`,
  ).bind(representativeId, payoutId).all<any>()
  return results ?? []
}

/** Atomically claim AVAILABLE rows only. Pending hold rows are never claimed.
 *  The target payout must still be processing so a concurrent abandon cannot
 *  attach funds to a failed payout row. */
export async function claimAvailableCommissionsForPayout(
  db: D1Database, representativeId: string, payoutId: string,
) {
  await db.prepare(
    `UPDATE representative_commissions
     SET payout_id = ?, status = 'processing'
     WHERE representative_id = ?
       AND status = 'available'
       AND frozen_at IS NULL
       AND (payout_id IS NULL OR payout_id = '')
       AND EXISTS (
         SELECT 1 FROM representative_payouts
         WHERE id = ? AND representative_id = ? AND status = 'processing'
       )`,
  ).bind(payoutId, representativeId, payoutId, representativeId).run()
  return listCommissionsForPayout(db, representativeId, payoutId)
}

export async function insertPayoutItems(
  db: D1Database,
  payoutId: string,
  rows: Array<{ id: string; amount_cents: number }>,
): Promise<void> {
  for (const row of rows) {
    await db.prepare(
      `INSERT INTO representative_payout_items (id, payout_id, commission_id, amount_cents)
       VALUES (?, ?, ?, ?)`,
    ).bind(uuid(), payoutId, row.id, row.amount_cents).run()
  }
}

/** Remove item rows for this payout only. Items for any other payout stay. */
export async function deletePayoutItemsForPayout(db: D1Database, payoutId: string): Promise<void> {
  if (!payoutId) return
  await db.prepare('DELETE FROM representative_payout_items WHERE payout_id = ?').bind(payoutId).run()
}

export async function markCommissionRefundDuringTransfer(db: D1Database, id: string, reason: string): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE representative_commissions
     SET failed_reason = ?
     WHERE id = ? AND status = 'processing' AND IFNULL(failed_reason, '') != ?`,
  ).bind(reason, id, reason).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function listCommissionsRefundedDuringTransfer(
  db: D1Database, representativeId: string, payoutId: string, reason: string,
) {
  const { results } = await db.prepare(
    `SELECT id, amount_cents, representative_id, payout_id, stripe_invoice_id
     FROM representative_commissions
     WHERE representative_id = ? AND payout_id = ? AND status = 'processing' AND failed_reason = ?`,
  ).bind(representativeId, payoutId, reason).all<any>()
  return results ?? []
}

export async function clearRefundDuringTransferReason(
  db: D1Database, representativeId: string, payoutId: string, reason: string,
): Promise<void> {
  await db.prepare(
    `UPDATE representative_commissions
     SET failed_reason = NULL
     WHERE representative_id = ? AND payout_id = ? AND failed_reason = ?`,
  ).bind(representativeId, payoutId, reason).run()
}

/** Full refund won before the Transfer. Keep the row reversed and detach it from the payout. */
export async function detachReversedCommission(
  db: D1Database, commissionId: string, payoutId: string,
): Promise<void> {
  await db.prepare(
    `UPDATE representative_commissions
     SET payout_id = NULL
     WHERE id = ? AND payout_id = ? AND status = 'reversed'`,
  ).bind(commissionId, payoutId).run()
}

export async function reverseCommissionsRefundedDuringTransfer(
  db: D1Database, representativeId: string, payoutId: string, reason: string,
): Promise<number> {
  const res = await db.prepare(
    `UPDATE representative_commissions
     SET status = 'reversed', reversed_at = ?, payout_id = NULL, failed_reason = NULL
     WHERE representative_id = ? AND payout_id = ? AND status = 'processing' AND failed_reason = ?`,
  ).bind(nowIso(), representativeId, payoutId, reason).run()
  return res.meta?.changes ?? 0
}

export async function updateRepresentativePayout(
  db: D1Database,
  payoutId: string,
  representativeId: string,
  fields: Partial<{
    amount_cents: number
    commission_count: number
    status: string
    stripe_transfer_id: string | null
    failure_reason: string | null
    retry_count: number
    submitted_at: string | null
    paid_at: string | null
  }>,
  onlyIfStatus?: string,
): Promise<number> {
  const sets: string[] = []
  const args: unknown[] = []
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    sets.push(`${k} = ?`)
    args.push(v)
  }
  if (!sets.length) return 0
  args.push(payoutId, representativeId)
  let sql = `UPDATE representative_payouts SET ${sets.join(', ')} WHERE id = ? AND representative_id = ?`
  if (onlyIfStatus) {
    sql += ' AND status = ?'
    args.push(onlyIfStatus)
  }
  const res = await db.prepare(sql).bind(...args).run()
  return res.meta?.changes ?? 0
}

export async function releaseProcessingCommissions(
  db: D1Database, representativeId: string, payoutId: string,
): Promise<void> {
  await db.prepare(
    `UPDATE representative_commissions
     SET status = 'available', payout_id = NULL
     WHERE representative_id = ? AND payout_id = ? AND status = 'processing'`,
  ).bind(representativeId, payoutId).run()
}

export async function markPayoutCommissionsPaid(
  db: D1Database, representativeId: string, payoutId: string, paidAt: string,
): Promise<number> {
  const res = await db.prepare(
    `UPDATE representative_commissions
     SET status = 'paid', paid_at = ?
     WHERE representative_id = ? AND payout_id = ? AND status = 'processing'`,
  ).bind(paidAt, representativeId, payoutId).run()
  return res.meta?.changes ?? 0
}

export async function listPendingCommissionsForRep(db: D1Database, representativeId: string) {
  const { results } = await db.prepare(
    `SELECT * FROM representative_commissions
     WHERE representative_id = ?
       AND status IN ('pending','failed','processing')
       AND (stripe_transfer_id IS NULL OR status = 'failed')
     ORDER BY created_at ASC`,
  ).bind(representativeId).all<any>()
  return results ?? []
}

export async function getSubscriptionByStripeId(db: D1Database, stripeSubId: string) {
  return db.prepare('SELECT * FROM subscriptions WHERE stripe_subscription_id = ?')
    .bind(stripeSubId).first<any>()
}

export async function listAllRepresentatives(db: D1Database) {
  const { results } = await db.prepare(
    `SELECT u.id, u.email, u.full_name, u.status AS user_status, u.created_at,
            r.referral_code, r.status AS rep_status,
            r.stripe_connect_account_id, r.stripe_connect_onboarded_at,
            (SELECT COUNT(*) FROM representative_referrals rr WHERE rr.representative_id = u.id) AS referral_count,
            (SELECT COUNT(*) FROM representative_referrals rr WHERE rr.representative_id = u.id AND rr.referred_role = 'homeowner') AS customer_count,
            (SELECT COUNT(*) FROM representative_referrals rr WHERE rr.representative_id = u.id AND rr.referred_role = 'pro') AS provider_count
     FROM users u
     JOIN representatives r ON r.user_id = u.id
     WHERE u.deleted_at IS NULL
     ORDER BY u.created_at DESC`,
  ).all<any>()
  return results ?? []
}

export async function adminListCommissions(db: D1Database, limit = 300) {
  const { results } = await db.prepare(
    `SELECT c.*,
            ru.full_name AS representative_name, ru.email AS representative_email,
            pu.full_name AS provider_name, pu.email AS provider_email
     FROM representative_commissions c
     JOIN users ru ON ru.id = c.representative_id
     JOIN users pu ON pu.id = c.service_provider_id
     ORDER BY c.created_at DESC
     LIMIT ?`,
  ).bind(limit).all<any>()
  return results ?? []
}

export async function getCommissionById(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM representative_commissions WHERE id = ?').bind(id).first<any>()
}

export async function listRepresentativeAudit(db: D1Database, limit = 200) {
  const { results } = await db.prepare(
    `SELECT a.*, u.email AS admin_email, u.full_name AS admin_name
     FROM representative_audit_log a
     JOIN users u ON u.id = a.admin_id
     ORDER BY a.created_at DESC
     LIMIT ?`,
  ).bind(limit).all<any>()
  return results ?? []
}

// ---------- Phase 2: unified subscription backend ----------
// One membership row per user (uq_sub_user) records which rail owns it.
// Every paid period from every rail is recorded once in
// subscription_payment_periods (external_payment_id is globally unique),
// which is the dedupe backbone for payments and commissions across rails.

export type SubscriptionRail = 'stripe' | 'apple' | 'google'

export async function getPaymentPeriodByExternalPaymentId(
  db: D1Database, externalPaymentId: string,
): Promise<any | null> {
  return db.prepare('SELECT * FROM subscription_payment_periods WHERE external_payment_id = ?')
    .bind(externalPaymentId).first<any>()
}

export async function insertPaymentPeriodIfAbsent(
  db: D1Database,
  d: {
    userId: string
    source: SubscriptionRail
    externalSubscriptionId?: string | null
    externalPaymentId: string
    plan?: string | null
    amountCents: number
    periodStart?: string | null
    periodEnd?: string | null
    cardFingerprint?: string | null
  },
): Promise<string | null> {
  const id = crypto.randomUUID()
  try {
    await db.prepare(
      `INSERT INTO subscription_payment_periods (
         id, user_id, source, external_subscription_id, external_payment_id,
         plan, amount_cents, period_start, period_end, card_fingerprint
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id, d.userId, d.source, d.externalSubscriptionId ?? null, d.externalPaymentId,
      d.plan ?? null, d.amountCents, d.periodStart ?? null, d.periodEnd ?? null,
      d.cardFingerprint ?? null,
    ).run()
    return id
  } catch (e) {
    // p362: only the unique payment id means "already recorded". Any
    // other failure (schema, storage, a bad row) must surface so the
    // webhook/client retries instead of a payment silently vanishing.
    if (isUniqueConstraintError(e)) return null
    throw e
  }
}

/** True only for a UNIQUE constraint violation, across D1 and SQLite
 * error spellings (D1 may carry the SQLite text on the cause). */
export function isUniqueConstraintError(e: unknown): boolean {
  const parts: string[] = []
  let cur: unknown = e
  for (let i = 0; i < 4 && cur; i++) {
    parts.push(cur instanceof Error ? cur.message : String(cur))
    cur = (cur as { cause?: unknown })?.cause
  }
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(parts.join(' '))
}

export async function getPaymentPeriodByPaymentId(db: D1Database, externalPaymentId: string) {
  return db.prepare('SELECT * FROM subscription_payment_periods WHERE external_payment_id = ?')
    .bind(externalPaymentId).first<any>()
}

export async function getSubscriptionByExternalId(db: D1Database, source: string, externalId: string) {
  return db.prepare('SELECT * FROM subscriptions WHERE source = ? AND external_id = ?')
    .bind(source, externalId).first<any>()
}

/** p453 (audit 222): the owner of a store subscription from the
 *  payment-period ledger. The membership row can be re-railed by a
 *  later purchase on another rail; ledger rows never move, so an Apple
 *  renewal notice can still find its person after a switch to Stripe. */
export async function getPaymentPeriodOwnerByExternalSubscriptionId(
  db: D1Database, source: string, externalSubscriptionId: string,
): Promise<string | null> {
  const row = await db.prepare(
    `SELECT user_id FROM subscription_payment_periods
     WHERE source = ? AND external_subscription_id = ?
     ORDER BY period_end DESC LIMIT 1`,
  ).bind(source, externalSubscriptionId).first<any>()
  return row?.user_id ? String(row.user_id) : null
}

/** p368: every account row an external subscription (e.g. an Apple
 *  original transaction) is tied to, from the membership rows and the
 *  payment-period ledger together — either one alone can be the only
 *  record of the tie. */
export async function listExternalSubscriptionOwnerIds(
  db: D1Database, source: string, externalId: string,
): Promise<string[]> {
  const { results } = await db.prepare(
    `SELECT user_id FROM subscriptions WHERE source = ? AND external_id = ?
     UNION
     SELECT user_id FROM subscription_payment_periods
      WHERE source = ? AND external_subscription_id = ?`,
  ).bind(source, externalId, source, externalId).all<{ user_id: string }>()
  return (results ?? []).map((r) => String(r.user_id))
}

/**
 * A verified payment from any rail lands on the user's ONE membership row:
 * status active, period end moves to the later of the two ends (a second
 * rail paying for overlapping time never double-extends), a pending
 * cancellation is cleared, and the row records the rail that paid last.
 */
export async function applyMembershipPayment(
  db: D1Database,
  d: {
    userId: string
    plan: string
    source: SubscriptionRail
    externalId: string
    periodEnd?: string | null
    cardFingerprint?: string | null
  },
): Promise<void> {
  // p362: one atomic upsert on the unique user row. The old read-then-
  // insert could throw on uq_sub_user when two first payments raced, and
  // that throw landed after the ledger insert — exactly the half-landed
  // payment the duplicate repair now also covers.
  await db.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, source, external_id, status, current_period_end, cancel_at_period_end, card_fingerprint, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, 0, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       plan = excluded.plan,
       source = excluded.source,
       external_id = excluded.external_id,
       status = 'active',
       current_period_end = CASE
         WHEN subscriptions.current_period_end IS NULL
           OR (excluded.current_period_end IS NOT NULL AND subscriptions.current_period_end < excluded.current_period_end)
         THEN excluded.current_period_end ELSE subscriptions.current_period_end END,
       cancel_at_period_end = 0,
       card_fingerprint = COALESCE(excluded.card_fingerprint, subscriptions.card_fingerprint),
       updated_at = excluded.updated_at`,
  ).bind(
    crypto.randomUUID(), d.userId, d.plan, d.source, d.externalId,
    d.periodEnd ?? null, d.cardFingerprint ?? null, nowIso(),
  ).run()
}

/** Mirror of setSubscriptionStatusByStripeId for non-Stripe rails. */
export async function setMembershipStatusByExternalId(
  db: D1Database, source: string, externalId: string, status: string,
  periodEnd?: string | null, cancelAtPeriodEnd?: number,
): Promise<boolean> {
  // p362: when the event names its period, it may only move a membership
  // that has not already paid past it — a delayed EXPIRED/failure for an
  // old period can never cancel a later one. Events with no period keep
  // the previous unconditional behavior.
  const res = await db.prepare(
    `UPDATE subscriptions SET status = ?, current_period_end = COALESCE(?, current_period_end),
       cancel_at_period_end = COALESCE(?, cancel_at_period_end), updated_at = ?
     WHERE source = ? AND external_id = ?
       AND (? IS NULL OR current_period_end IS NULL OR current_period_end <= ?)`,
  ).bind(
    status, periodEnd ?? null, cancelAtPeriodEnd ?? null, nowIso(), source, externalId,
    periodEnd ?? null, periodEnd ?? null,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

/** p362: the auto-renew flag alone, for the event's own period. The old
 * path read the status and wrote it back, so a status change landing
 * between the two was silently reverted. */
export async function setMembershipCancelFlagByExternalId(
  db: D1Database, source: string, externalId: string, cancelAtPeriodEnd: number,
  periodEnd?: string | null,
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE subscriptions SET cancel_at_period_end = ?, updated_at = ?
     WHERE source = ? AND external_id = ?
       AND (? IS NULL OR current_period_end IS NULL OR current_period_end <= ?)`,
  ).bind(
    cancelAtPeriodEnd, nowIso(), source, externalId,
    periodEnd ?? null, periodEnd ?? null,
  ).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Light rail bookkeeping for the legacy Stripe path: source/external/fingerprint only. */
export async function setSubscriptionRailInfo(
  db: D1Database, userId: string, source: SubscriptionRail, externalId: string,
  cardFingerprint?: string | null,
): Promise<void> {
  await db.prepare(
    `UPDATE subscriptions SET source = ?, external_id = ?,
       card_fingerprint = COALESCE(?, card_fingerprint), updated_at = ?
     WHERE user_id = ?`,
  ).bind(source, externalId, cardFingerprint ?? null, nowIso(), userId).run()
}

/** Commissions for one provider whose billing periods overlap [start, end). */
export async function listOverlappingCommissions(
  db: D1Database, serviceProviderId: string, periodStart: string, periodEnd: string,
) {
  const { results } = await db.prepare(
    `SELECT c.*, p.source AS period_source
     FROM representative_commissions c
     LEFT JOIN subscription_payment_periods p ON p.id = c.payment_period_id
     WHERE c.service_provider_id = ?
       AND c.status NOT IN ('canceled', 'reversed', 'failed')
       AND c.billing_period_start IS NOT NULL AND c.billing_period_end IS NOT NULL
       AND c.billing_period_start < ? AND ? < c.billing_period_end
     ORDER BY c.created_at ASC`,
  ).bind(serviceProviderId, periodEnd, periodStart).all<any>()
  return results ?? []
}

export async function linkCommissionPaymentPeriod(
  db: D1Database, commissionId: string, paymentPeriodId: string,
): Promise<void> {
  await db.prepare('UPDATE representative_commissions SET payment_period_id = ? WHERE id = ?')
    .bind(paymentPeriodId, commissionId).run()
}

/** Freeze an unpaid commission while a chargeback dispute is open. One write, guarded. */
export async function freezeCommissionForDispute(
  db: D1Database, commissionId: string, disputeId: string,
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE representative_commissions
     SET frozen_at = ?, dispute_id = ?
     WHERE id = ? AND status IN ('pending', 'available') AND frozen_at IS NULL
       AND (payout_id IS NULL OR payout_id = '')`,
  ).bind(nowIso(), disputeId, commissionId).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Link a dispute to a commission of any status (audit trail for settled outcomes). */
export async function linkCommissionDispute(
  db: D1Database, commissionId: string, disputeId: string,
): Promise<void> {
  await db.prepare(
    'UPDATE representative_commissions SET dispute_id = ? WHERE id = ? AND dispute_id IS NULL',
  ).bind(disputeId, commissionId).run()
}

export async function unfreezeCommission(db: D1Database, commissionId: string): Promise<boolean> {
  const res = await db.prepare(
    'UPDATE representative_commissions SET frozen_at = NULL WHERE id = ? AND frozen_at IS NOT NULL',
  ).bind(commissionId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function listCommissionsByDispute(db: D1Database, disputeId: string) {
  const { results } = await db.prepare(
    'SELECT * FROM representative_commissions WHERE dispute_id = ? ORDER BY created_at ASC',
  ).bind(disputeId).all<any>()
  return results ?? []
}

/** How many OTHER users have paid with the same card fingerprint (fraud signal). */
export async function countOtherUsersByCardFingerprint(
  db: D1Database, fingerprint: string, exceptUserId: string,
): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(DISTINCT user_id) AS n FROM subscription_payment_periods
     WHERE card_fingerprint = ? AND user_id != ?`,
  ).bind(fingerprint, exceptUserId).first<any>()
  return Number(row?.n || 0)
}

export async function reorderRealtorListingPhotos(
  db: D1Database, listingId: string, photoIds: string[],
): Promise<void> {
  if (!photoIds.length) return
  await db.batch(photoIds.map((pid, i) =>
    db.prepare('UPDATE realtor_listing_photos SET sort = ? WHERE id = ? AND listing_id = ?')
      .bind(i, pid, listingId)))
}

// ── Transaction (Buy & Sell) property photos ────────────────────────────────
// Private workspace photos: served only through the owner-guarded transaction
// endpoints, never through any public payload.
export async function listTransactionPhotos(db: D1Database, transactionId: string) {
  const { results } = await db.prepare(
    `SELECT tp.*, m.mime AS mime
     FROM transaction_photos tp
     LEFT JOIN media m ON m.key = tp.key
     WHERE tp.transaction_id = ?
     ORDER BY tp.sort, tp.created_at`,
  ).bind(transactionId).all<any>()
  return results ?? []
}

export const TRANSACTION_PHOTO_LIMIT = 10

/**
 * Add one Buy & Sell photo, or null when the deal is already at the
 * 10-photo cap. p455 (audit 193): the cap lives inside the INSERT
 * itself (same shape as addRealtorListingPhoto) — the old route-level
 * count-then-insert let two racing adds at 9 photos both pass and
 * land 11. Sort appends last, as before.
 */
export async function addTransactionPhoto(
  db: D1Database, transactionId: string, key: string,
): Promise<string | null> {
  const id = uuid()
  const res = await db.prepare(
    `INSERT INTO transaction_photos (id, transaction_id, key, sort)
     SELECT ?, ?, ?, COALESCE((SELECT MAX(sort) FROM transaction_photos WHERE transaction_id = ?), -1) + 1
     WHERE (SELECT COUNT(*) FROM transaction_photos WHERE transaction_id = ?) < ?`,
  ).bind(id, transactionId, key, transactionId, transactionId, TRANSACTION_PHOTO_LIMIT).run()
  if ((res.meta?.changes ?? 0) === 0) return null
  // Promote first photo to cover when none set. Only on a real insert.
  await db.prepare('UPDATE transactions SET cover_key = COALESCE(cover_key, ?), updated_at = ? WHERE id = ?')
    .bind(key, nowIso(), transactionId).run()
  return id
}

export async function deleteTransactionPhoto(
  db: D1Database, photoId: string, realtorId: string,
): Promise<string | null> {
  const row = await db.prepare(
    `SELECT tp.key, tp.transaction_id, t.cover_key
     FROM transaction_photos tp
     JOIN transactions t ON t.id = tp.transaction_id
     WHERE tp.id = ? AND t.realtor_id = ?`,
  ).bind(photoId, realtorId).first<{ key: string; transaction_id: string; cover_key: string | null }>()
  if (!row) return null
  await db.prepare('DELETE FROM transaction_photos WHERE id = ?').bind(photoId).run()
  if (row.cover_key === row.key) {
    const next = await db.prepare(
      'SELECT key FROM transaction_photos WHERE transaction_id = ? ORDER BY sort, created_at LIMIT 1',
    ).bind(row.transaction_id).first<{ key: string }>()
    await db.prepare('UPDATE transactions SET cover_key = ?, updated_at = ? WHERE id = ?')
      .bind(next?.key ?? null, nowIso(), row.transaction_id).run()
  }
  return row.key
}

export async function reorderTransactionPhotos(
  db: D1Database, transactionId: string, photoIds: string[],
): Promise<void> {
  if (!photoIds.length) return
  await db.batch(photoIds.map((pid, i) =>
    db.prepare('UPDATE transaction_photos SET sort = ? WHERE id = ? AND transaction_id = ?')
      .bind(i, pid, transactionId)))
}

export async function setTransactionCover(
  db: D1Database, transactionId: string, key: string,
): Promise<void> {
  await db.prepare('UPDATE transactions SET cover_key = ?, updated_at = ? WHERE id = ?')
    .bind(key, nowIso(), transactionId).run()
}

export async function listAcceptedConsultTimes(db: D1Database, realtorId: string): Promise<string[]> {
  const { results } = await db.prepare(
    "SELECT requested_at FROM realtor_consult_requests WHERE realtor_id = ? AND status = 'accepted' AND requested_at > strftime('%Y-%m-%dT%H:%M:%SZ','now')",
  ).bind(realtorId).all<any>()
  return (results ?? []).map((r: any) => String(r.requested_at))
}

export async function updateTransactionDetails(
  db: D1Database, id: string, realtorId: string,
  d: {
    property_address?: string; side?: string | null; title?: string | null
    sale_price_cents?: number | null; client_id?: string | null; listing_id?: string | null
  },
): Promise<boolean> {
  const sets: string[] = []
  const vals: unknown[] = []
  if (d.property_address !== undefined && d.property_address !== '') {
    // p455 (audit 186): an empty string means "no address given" (a
    // deal created without one), NOT a failed save — the old
    // return-false made every edit of a no-address deal fail. The
    // field is left unchanged; there is no clear-address action.
    sets.push('property_address = ?'); vals.push(d.property_address)
  }
  if (d.side !== undefined) { sets.push('side = ?'); vals.push(d.side) }
  if (d.title !== undefined) { sets.push('title = ?'); vals.push(d.title) }
  if (d.sale_price_cents !== undefined) { sets.push('sale_price_cents = ?'); vals.push(d.sale_price_cents) }
  if (d.client_id !== undefined) { sets.push('client_id = ?'); vals.push(d.client_id) }
  if (d.listing_id !== undefined) { sets.push('listing_id = ?'); vals.push(d.listing_id) }
  if (!sets.length) return false
  sets.push('updated_at = ?'); vals.push(nowIso())
  const res = await db.prepare(
    `UPDATE transactions SET ${sets.join(', ')} WHERE id = ? AND realtor_id = ?`,
  ).bind(...vals, id, realtorId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function deleteTransaction(db: D1Database, id: string, realtorId: string): Promise<boolean> {
  const tx = await db.prepare('SELECT id FROM transactions WHERE id = ? AND realtor_id = ?')
    .bind(id, realtorId).first()
  if (!tx) return false
  await db.batch([
    db.prepare('DELETE FROM checklist_items WHERE transaction_id = ?').bind(id),
    db.prepare('DELETE FROM deadlines WHERE transaction_id = ?').bind(id),
    db.prepare('DELETE FROM inspection_items WHERE transaction_id = ?').bind(id),
    db.prepare('DELETE FROM portal_tokens WHERE transaction_id = ?').bind(id),
    db.prepare('DELETE FROM transactions WHERE id = ?').bind(id),
  ])
  return true
}

export async function updateChecklistItemLabel(
  db: D1Database, itemId: string, realtorId: string, label: string, txId: string,
): Promise<boolean> {
  // #205: the item must belong to the deal in the address (txId), not
  // just to some deal of the same realtor.
  const res = await db.prepare(
    `UPDATE checklist_items SET label = ?
     WHERE id = ? AND transaction_id = ?
       AND transaction_id IN (SELECT id FROM transactions WHERE realtor_id = ?)`,
  ).bind(label, itemId, txId, realtorId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function deleteChecklistItem(
  db: D1Database, itemId: string, realtorId: string, txId: string,
): Promise<boolean> {
  // #205: pin the deal from the address, as in updateChecklistItemLabel.
  const res = await db.prepare(
    `DELETE FROM checklist_items
     WHERE id = ? AND transaction_id = ?
       AND transaction_id IN (SELECT id FROM transactions WHERE realtor_id = ?)`,
  ).bind(itemId, txId, realtorId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function updateDeadlineDetails(
  db: D1Database, id: string, realtorId: string,
  d: { label?: string | null; due_at?: string; kind?: string },
  txId: string,
): Promise<boolean> {
  const sets: string[] = []
  const vals: unknown[] = []
  if (d.label !== undefined) { sets.push('label = ?'); vals.push(d.label) }
  if (d.due_at !== undefined) { sets.push('due_at = ?'); vals.push(d.due_at) }
  if (d.kind !== undefined) { sets.push('kind = ?'); vals.push(d.kind) }
  if (!sets.length) return false
  // #205: pin the deal from the address, as in updateChecklistItemLabel.
  const res = await db.prepare(
    `UPDATE deadlines SET ${sets.join(', ')}
     WHERE id = ? AND transaction_id = ?
       AND transaction_id IN (SELECT id FROM transactions WHERE realtor_id = ?)`,
  ).bind(...vals, id, txId, realtorId).run()
  return (res.meta?.changes ?? 0) > 0
}

export async function deleteDeadline(
  db: D1Database, id: string, realtorId: string, txId: string,
): Promise<boolean> {
  // #205: pin the deal from the address, as in updateChecklistItemLabel.
  const res = await db.prepare(
    `DELETE FROM deadlines
     WHERE id = ? AND transaction_id = ?
       AND transaction_id IN (SELECT id FROM transactions WHERE realtor_id = ?)`,
  ).bind(id, txId, realtorId).run()
  return (res.meta?.changes ?? 0) > 0
}


// ---- Realtor personal calendar (migration 0092) ----

export async function listRealtorCalendarDeadlines(db: D1Database, realtorId: string) {
  // #188: only ACTIVE deals feed the calendar — a closed or
  // cancelled deal's unfinished deadlines used to sit there labelled
  // Overdue forever. Matches listRealtorDeadlinesForCalendar.
  const { results } = await db.prepare(
    `SELECT d.id, d.transaction_id, d.kind, d.label, d.due_at, d.is_done,
            t.property_address AS property_address, cl.name AS client_name
       FROM deadlines d
       JOIN transactions t ON t.id = d.transaction_id
       LEFT JOIN clients cl ON cl.id = t.client_id
      WHERE t.realtor_id = ? AND t.status = 'active'
      ORDER BY d.due_at`,
  ).bind(realtorId).all<any>()
  return results ?? []
}

export async function listRealtorEvents(db: D1Database, realtorId: string) {
  const { results } = await db.prepare(
    'SELECT * FROM realtor_events WHERE realtor_id = ? ORDER BY starts_at',
  ).bind(realtorId).all<any>()
  return results ?? []
}

export async function getRealtorEvent(db: D1Database, id: string) {
  return db.prepare('SELECT * FROM realtor_events WHERE id = ?').bind(id).first<any>()
}

export async function createRealtorEvent(
  db: D1Database, realtorId: string,
  e: { title: string; kind: string; starts_at: string; ends_at: string | null; notes: string | null; reminder_minutes: number | null },
): Promise<string> {
  const id = uuid()
  await db.prepare(
    'INSERT INTO realtor_events (id, realtor_id, title, kind, starts_at, ends_at, notes, reminder_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, realtorId, e.title, e.kind, e.starts_at, e.ends_at, e.notes, e.reminder_minutes).run()
  return id
}

export async function updateRealtorEvent(
  db: D1Database, id: string,
  e: { title: string; kind: string; starts_at: string; ends_at: string | null; notes: string | null; reminder_minutes: number | null },
): Promise<void> {
  await db.prepare(
    "UPDATE realtor_events SET title = ?, kind = ?, starts_at = ?, ends_at = ?, notes = ?, reminder_minutes = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
  ).bind(e.title, e.kind, e.starts_at, e.ends_at, e.notes, e.reminder_minutes, id).run()
}

export async function deleteRealtorEvent(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM realtor_events WHERE id = ?').bind(id).run()
}
