import { isQaFixtureListing } from './qaFixtures'

/** Trades stored as a JSON string or an already-parsed array. */
export function proCategoryList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((v) => String(v).trim()).filter(Boolean)
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean)
    } catch { /* not JSON */ }
  }
  return []
}

export type ProDirectoryInput = {
  visibility?: string | null
  categories?: unknown
  businessName?: string | null
  fullName?: string | null
  serviceAreaZip?: string | null
  accountStatus?: string | null
  /** When Stripe is live, Find a Pro already drops unpaid/lapsed pros. */
  stripeLive: boolean
  subscriptionStatus?: string | null
  subscriptionPeriodEnd?: string | null
  bio?: string | null
}

/**
 * Single public-discovery rule for Find a Pro, the public profile, the pro
 * dashboard pill, and Settings. The stored field remains pro_profiles.visibility.
 * Subscription status is only applied when Stripe is live — the same gate the
 * directory already used. It is not a second visibility column.
 */
export function isProDirectoryListed(input: ProDirectoryInput): boolean {
  if (String(input.accountStatus || 'active') !== 'active') return false
  if (input.visibility !== 'live') return false
  const name = String(input.businessName || input.fullName || '').trim()
  if (isQaFixtureListing(name, input.bio)) return false
  const cats = proCategoryList(input.categories)
  const zip = String(input.serviceAreaZip || '').trim()
  if (!cats.length || !name || zip.length < 5) return false
  if (input.stripeLive) {
    const sub = String(input.subscriptionStatus || '')
    if (sub !== 'active' && sub !== 'trialing') return false
    // Dec 16: an active row past its period end is lapsed (a missed
    // Apple notice must not keep a Pro listed), same as Realtors.
    if (input.subscriptionPeriodEnd && input.subscriptionPeriodEnd <= new Date().toISOString()) return false
  }
  return true
}

export interface DirectoryProRow {
  categories?: unknown
  business_name?: string | null
  full_name?: string | null
  service_area_zip?: string | null
  sub_status?: string | null
  bio?: string | null
}

/**
 * The directory route's filter for one listDirectoryPros row. SQL already
 * pinned visibility 'live' and account 'active'; this is the rest of the
 * one rule (complete profile, no QA fixture, active membership when
 * Stripe is live). Name search asks this same helper whether an exact
 * match will actually be listed, so the two can never drift apart.
 */
export function isListedDirectoryProRow(row: DirectoryProRow, stripeLive: boolean): boolean {
  return isProDirectoryListed({
    visibility: 'live',
    categories: row.categories,
    businessName: row.business_name,
    fullName: row.full_name,
    serviceAreaZip: row.service_area_zip,
    accountStatus: 'active',
    stripeLive,
    subscriptionStatus: row.sub_status,
    bio: row.bio,
  })
}
