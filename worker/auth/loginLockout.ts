// #64 (Gabriel ruled Dec 19, 2026): per-account sign-in lockout.
// After 10 wrong-password tries inside a 15-minute window, the account
// locks for 15 minutes: even the correct password is refused until the
// lock expires. A successful sign-in clears the failure count.
// State lives in rate_limit_buckets (the same durable D1 store as the
// per-email password-reset cap, p454) under two keys per email:
//   login-fail:<email>  fixed-window failure counter
//   login-lock:<email>  row present with reset_at in the future = locked
// Keyed by normalized email: one address can hold one account per role,
// and the lock guards the address at the door, whichever portal is tried.

export const LOGIN_LOCK_MAX_FAILURES = 10
export const LOGIN_LOCK_WINDOW_MS = 15 * 60 * 1000
export const LOGIN_LOCK_DURATION_MS = 15 * 60 * 1000

export function loginFailBucketId(emailNorm: string): string {
  return `login-fail:${emailNorm}`
}

export function loginLockBucketId(emailNorm: string): string {
  return `login-lock:${emailNorm}`
}

/** Epoch ms until which the account is locked, or null when not locked. */
export async function getLoginLockUntil(
  db: D1Database, emailNorm: string, nowMs: number,
): Promise<number | null> {
  const row = await db.prepare(
    'SELECT reset_at FROM rate_limit_buckets WHERE id = ?',
  ).bind(loginLockBucketId(emailNorm)).first<{ reset_at: number }>()
  if (!row) return null
  const until = Number(row.reset_at)
  return until > nowMs ? until : null
}

/**
 * Record one wrong-password try. When the count reaches the cap inside
 * the window, the lock is armed for LOGIN_LOCK_DURATION_MS from now.
 */
export async function recordLoginFailure(
  db: D1Database, emailNorm: string, nowMs: number,
): Promise<{ count: number; lockedUntil: number | null }> {
  const resetAt = nowMs + LOGIN_LOCK_WINDOW_MS
  const row = await db.prepare(
    `INSERT INTO rate_limit_buckets (id, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET
       count = CASE WHEN rate_limit_buckets.reset_at <= ? THEN 1 ELSE rate_limit_buckets.count + 1 END,
       reset_at = CASE WHEN rate_limit_buckets.reset_at <= ? THEN excluded.reset_at ELSE rate_limit_buckets.reset_at END
     RETURNING count, reset_at`,
  ).bind(loginFailBucketId(emailNorm), resetAt, nowMs, nowMs)
    .first<{ count: number; reset_at: number }>()
  const count = Number(row?.count ?? 1)
  if (count < LOGIN_LOCK_MAX_FAILURES) return { count, lockedUntil: null }
  const lockedUntil = nowMs + LOGIN_LOCK_DURATION_MS
  await db.prepare(
    `INSERT INTO rate_limit_buckets (id, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET count = 1, reset_at = excluded.reset_at`,
  ).bind(loginLockBucketId(emailNorm), lockedUntil).run()
  return { count, lockedUntil }
}

/** A correct password wipes the slate: failure count and lock rows go. */
export async function clearLoginFailures(db: D1Database, emailNorm: string): Promise<void> {
  await db.prepare('DELETE FROM rate_limit_buckets WHERE id IN (?, ?)')
    .bind(loginFailBucketId(emailNorm), loginLockBucketId(emailNorm)).run()
}
