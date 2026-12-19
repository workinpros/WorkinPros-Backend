import { isQaFixtureListing } from './qaFixtures'
import { isStubBlockedSubscription } from './billingState'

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
  /** #102: the account email — fixture detection keys on it, never the name. */
  email?: string | null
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
  if (isQaFixtureListing(name, input.bio, input.email)) return false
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
  sub_stripe_id?: string | null
  sub_source?: string | null
  sub_external_id?: string | null
  bio?: string | null
  account_email?: string | null
}

/**
 * The directory route's filter for one listDirectoryPros row. SQL already
 * pinned visibility 'live' and account 'active'; this is the rest of the
 * one rule (complete profile, no QA fixture, active membership when
 * Stripe is live). Name search asks this same helper whether an exact
 * match will actually be listed, so the two can never drift apart.
 */
export function isListedDirectoryProRow(row: DirectoryProRow, stripeLive: boolean): boolean {
  // #247: a stub membership never lists in a live environment — the
  // same rail rule the billing summary uses.
  if (isStubBlockedSubscription(
    { source: row.sub_source, stripe_subscription_id: row.sub_stripe_id, external_id: row.sub_external_id },
    stripeLive,
  )) return false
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
    email: row.account_email,
  })
}

// ── #100: the Pro "Profile verified" badge, computed live ──────────
// The badge is granted by autoApproveProBadge (db/queries.ts) when
// the profile basics — name + business name + phone — are all
// filled, and pro_profiles.verified_status stores that grant. The
// stored value used to be trusted forever: remove the phone or the
// business name later and the badge stayed. Like the Realtor side
// (realtorSetupComplete), the badge is now DERIVED at payload time:
// an 'approved' grant only shows while the basics that earned it are
// still present. The stored row is untouched (admin history keeps
// the grant); a payload can never show a stale badge.
export function proBadgeMissing(input: {
  full_name?: unknown; business_name?: unknown; phone?: unknown
}): string[] {
  const missing: string[] = []
  if (!String(input.full_name ?? '').trim()) missing.push('name')
  if (!String(input.business_name ?? '').trim()) missing.push('business name')
  if (!String(input.phone ?? '').trim()) missing.push('phone')
  return missing
}

export function proBadgeBasicsComplete(input: {
  full_name?: unknown; business_name?: unknown; phone?: unknown
}): boolean {
  return proBadgeMissing(input).length === 0
}

export function liveProVerifiedStatus(row: {
  verified_status?: unknown; verified_tier?: unknown
  full_name?: unknown; business_name?: unknown; phone?: unknown
}): { verified_status: string; verified_tier: number } {
  const status = String(row.verified_status || 'none')
  const tier = Number(row.verified_tier || 0)
  if (status !== 'approved') return { verified_status: status, verified_tier: tier }
  return proBadgeBasicsComplete(row)
    ? { verified_status: 'approved', verified_tier: tier }
    : { verified_status: 'none', verified_tier: 0 }
}
