// Phase 1 — universal affiliate portals.
//
// Every WorkinPros account (homeowner, pro, realtor, representative) owns ONE
// affiliate portal (a row in `representatives`). The portal belongs to the
// PERSON, not to one role login: an account is a separate user row per role
// sharing one email, so the portal is resolved across all of a person's rows
// and, when minted, anchored to their earliest account row. Portals minted
// before Phase 1 (on representative signups) resolve exactly as before —
// no records move, no codes change.

import {
  getRepresentativeByUserId, getUserById, insertRepresentative, uniqueRepresentativeCode,
} from '../db/queries'
import { generateReferralCode } from './representative'

export type AffiliatePortalRow = NonNullable<Awaited<ReturnType<typeof getRepresentativeByUserId>>>

async function portalByEmail(db: D1Database, email: string): Promise<AffiliatePortalRow | null> {
  return db.prepare(
    `SELECT r.* FROM representatives r
     JOIN users u ON u.id = r.user_id
     WHERE lower(u.email) = lower(?) AND u.deleted_at IS NULL
     ORDER BY r.created_at ASC
     LIMIT 1`,
  ).bind(email).first<AffiliatePortalRow>()
}

async function earliestUserIdForEmail(db: D1Database, email: string): Promise<string | null> {
  const row = await db.prepare(
    `SELECT id FROM users
     WHERE lower(email) = lower(?) AND deleted_at IS NULL
     ORDER BY created_at ASC
     LIMIT 1`,
  ).bind(email).first<{ id: string }>()
  return row?.id ?? null
}

/** The person's affiliate portal, whichever of their role logins owns it. Null when none exists yet. */
export async function resolveAffiliatePortal(
  db: D1Database, userId: string,
): Promise<AffiliatePortalRow | null> {
  const direct = await getRepresentativeByUserId(db, userId)
  if (direct) return direct
  const user = await getUserById(db, userId)
  if (!user || !user.email) return null
  return portalByEmail(db, user.email)
}

/**
 * Resolve the person's portal, minting it when missing. Minting anchors the
 * portal to the person's earliest account row so every role login resolves
 * the same portal (and the same REP code) forever. Idempotent and race-safe:
 * a parallel signup for the same person yields the same single portal.
 */
export async function ensureAffiliatePortal(
  db: D1Database, userId: string,
): Promise<AffiliatePortalRow | null> {
  const existing = await resolveAffiliatePortal(db, userId)
  if (existing) return existing
  const user = await getUserById(db, userId)
  if (!user || !user.email || user.role === 'admin') return null
  const ownerId = (await earliestUserIdForEmail(db, user.email)) ?? user.id
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = await uniqueRepresentativeCode(db, generateReferralCode)
    try {
      await insertRepresentative(db, ownerId, code)
    } catch {
      const raced = await resolveAffiliatePortal(db, userId)
      if (raced) return raced
      continue
    }
    return getRepresentativeByUserId(db, ownerId)
  }
  return resolveAffiliatePortal(db, userId)
}
