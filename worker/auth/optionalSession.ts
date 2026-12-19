import { hashToken, sessionAbsoluteExpiry } from './session'
import { getSessionByTokenHash, getUserById, nowIso } from '../db/queries'

/**
 * #73: the ONE optional-session check for the side doors — public
 * pages that behave differently for a signed-in viewer (directory
 * profiles, insights view counting, portal views, file reads, lead
 * capture). Same strength as sessionGuard: session expiry, the
 * 90-day absolute-lifetime cap, and the account-status refusal.
 * A banned / suspended / deactivated account is a guest here, never
 * a signed-in viewer. Returns the user row, or null for a guest.
 */
export async function optionalSessionUser(
  db: D1Database, token: string | null,
): Promise<Awaited<ReturnType<typeof getUserById>>> {
  if (!token) return null
  try {
    const session = await getSessionByTokenHash(db, await hashToken(token))
    if (!session || session.expires_at < nowIso()) return null
    const absCap = sessionAbsoluteExpiry(session.created_at)
    if (absCap !== null && absCap <= nowIso()) return null
    const user = await getUserById(db, session.user_id)
    if (!user || user.status === 'banned' || user.status === 'suspended' || user.status === 'deactivated') return null
    return user
  } catch {
    return null
  }
}

export async function optionalSessionUserId(
  db: D1Database, token: string | null,
): Promise<string | null> {
  const user = await optionalSessionUser(db, token)
  return user?.id ?? null
}
