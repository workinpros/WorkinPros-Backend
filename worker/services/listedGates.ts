import { getProProfile, getRealtorProfile, getSubscription, getUserById } from '../db/queries'
import { isProDirectoryListed } from './proVisibility'
import { isLive, isProductionEnv } from './stripe'
import { isStubBlockedSubscription } from './billingState'
import { healProCategories } from './healProCategories'
import { validAreas } from './areas'
import type { Env } from '../types'

function jsonArr(s: any): unknown[] { try { return JSON.parse(s) } catch { return [] } }

/** Same discovery result Find a Pro uses. Stored visibility stays the toggle. */
export async function directoryListedForPro(env: Env, userId: string, categories?: unknown): Promise<boolean> {
  const user = await getUserById(env.DB, userId)
  const prof = user ? await getProProfile(env.DB, userId) : null
  if (!user || !prof) return false
  const sub = await getSubscription(env.DB, userId)
  const cats = categories ?? await healProCategories(env.DB, userId, jsonArr(prof.categories))
  // #247: a stub membership never lists in a live environment — the
  // billing summary's rail rule.
  const stubBlocked = isStubBlockedSubscription(sub, isLive(env) || isProductionEnv(env))
  return isProDirectoryListed({
    visibility: prof.visibility,
    categories: cats,
    businessName: prof.business_name,
    fullName: user.full_name,
    serviceAreaZip: prof.service_area_zip,
    accountStatus: user.status,
    email: user.email,
    stripeLive: isLive(env),
    subscriptionStatus: stubBlocked ? 'none' : sub?.status,
    subscriptionPeriodEnd: sub?.current_period_end,
    bio: prof.bio,
  })
}

export function realtorSetupComplete(p: any): boolean {
  return !!String(p?.brokerage ?? '').trim() && validAreas(jsonArr(p?.areas_served)).length > 0
}

/** The one public-contact door rule: active + live + complete + paying,
 *  exactly like the directory and public profile. */
export async function listedRealtorProfile(db: D1Database, realtor: any, liveLike?: boolean): Promise<any | null> {
  if (!realtor || realtor.role !== 'realtor' || realtor.status !== 'active') return null
  const prof = await getRealtorProfile(db, realtor.id)
  if (!prof || prof.visibility !== 'live' || !realtorSetupComplete(prof)) return null
  const sub = await getSubscription(db, realtor.id)
  // #247: a stub membership never lists in a live environment — the
  // billing summary's rail rule (callers pass the environment verdict).
  if (isStubBlockedSubscription(sub, !!liveLike)) return null
  const periodOk = !sub?.current_period_end
    || Number.isNaN(Date.parse(sub.current_period_end))
    || Date.parse(sub.current_period_end) > Date.now()
  if (!sub || (sub.status !== 'active' && sub.status !== 'trialing') || !periodOk) return null
  return prof
}
