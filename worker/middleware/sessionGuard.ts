// Validates the session cookie → loads the user → sets context vars. 401 if missing/invalid.
// Also enforces account status: banned/suspended users are rejected.

import type { MiddlewareHandler } from 'hono'
import type { Env, Vars } from '../types'
import { readSessionToken, readBearerToken, hashToken, clearSessionCookie, expiryIso, sessionAbsoluteExpiry, sessionRenewalDue } from '../auth/session'
import { getSessionByTokenHash, getUserById, deleteSessionByTokenHash, extendSessionExpiry, nowIso } from '../db/queries'
import { csrfRequestAllowed } from './csrf'

export const sessionGuard: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> = async (c, next) => {
  const token = readSessionToken(c)
  if (!token) return c.json({ error: 'Not authenticated' }, 401)
  // Bearer tokens are the secret (stored in the OS keychain). Cookie sessions still
  // require same-origin CSRF checks because browsers attach cookies automatically.
  if (!readBearerToken(c) && !csrfRequestAllowed(c.req.raw, c.env.ALLOWED_PREVIEW_ORIGINS)) {
    return c.json({ error: 'Cross-site request blocked' }, 403)
  }

  const tokenHash = await hashToken(token)
  const session = await getSessionByTokenHash(c.env.DB, tokenHash)
  // Round 1: the absolute lifetime caps even a renewed session.
  const absCap = session ? sessionAbsoluteExpiry(session.created_at) : null
  if (!session || session.expires_at < nowIso() || (absCap !== null && absCap <= nowIso())) {
    if (session) await deleteSessionByTokenHash(c.env.DB, tokenHash)
    clearSessionCookie(c)
    return c.json({ error: 'Session expired' }, 401)
  }

  const user = await getUserById(c.env.DB, session.user_id)
  if (!user) {
    await deleteSessionByTokenHash(c.env.DB, tokenHash)
    clearSessionCookie(c)
    return c.json({ error: 'Account not found' }, 401)
  }
  if (user.status === 'banned' || user.status === 'suspended' || user.status === 'deactivated') {
    return c.json({ error: user.status === 'deactivated' ? 'This portal has been deactivated' : `Account ${user.status}` }, 403)
  }

  // Step 12 (CC-16): sliding renewal for app (Bearer) sessions. An
  // active user never hits the 7-day wall — with less than 3 days
  // left, use extends the session to a fresh 7 days; 7 days of no
  // use still expires it (handled above). Only the same token's row
  // is extended, only after the expiry and account-status checks
  // above have passed, and a failed extension never fails the
  // request. Cookie (website) sessions are unchanged.
  if (readBearerToken(c) && sessionRenewalDue(session.expires_at)) {
    try {
      let newExpiry = expiryIso()
      if (absCap !== null && absCap < newExpiry) newExpiry = absCap
      if (newExpiry !== session.expires_at) await extendSessionExpiry(c.env.DB, tokenHash, newExpiry)
    } catch { /* renewal retries on the next request */ }
  }

  c.set('userId', user.id)
  c.set('role', user.role)
  c.set('status', user.status)
  c.set('email', user.email)
  await next()
}
