// Affiliate commission amount is an ADMIN setting stored in app_config.
// Integer cents. Never taken from affiliate/client requests. No migration.

import type { Env } from '../types'
import { getAppConfig, setAppConfig } from '../db/queries'
import { AFFILIATE_HOLD_DAYS } from './affiliateLedger'

/** app_config key. Plain integer cents string. */
export const AFFILIATE_COMMISSION_CENTS_KEY = 'affiliate_commission_cents'

/** Authorized default until an admin saves a value. Matches current production $3. */
export const DEFAULT_AFFILIATE_COMMISSION_CENTS = 300

export const MIN_AFFILIATE_COMMISSION_CENTS = 1
export const MAX_AFFILIATE_COMMISSION_CENTS = 100_000 // $1,000.00

export type ParsedAffiliateCommission =
  | { ok: true; amountCents: number }
  | { ok: false; error: string }

/**
 * Validate integer cents from admin input or stored config.
 * Rejects negatives, zero, floats, non-numeric, and oversized values.
 */
export function parseAffiliateCommissionCents(raw: unknown): ParsedAffiliateCommission {
  if (raw == null || raw === '') {
    return { ok: false, error: 'Commission amount is required' }
  }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isInteger(n)) {
    return { ok: false, error: 'Commission must be a whole number of cents' }
  }
  if (n < MIN_AFFILIATE_COMMISSION_CENTS) {
    return { ok: false, error: 'Commission must be at least 1 cent' }
  }
  if (n > MAX_AFFILIATE_COMMISSION_CENTS) {
    return { ok: false, error: `Commission cannot exceed ${MAX_AFFILIATE_COMMISSION_CENTS} cents` }
  }
  return { ok: true, amountCents: n }
}

export type ResolvedAffiliateCommission = {
  amountCents: number
  configured: boolean
}

/**
 * Read the authorized Admin commission. Missing config uses the $3 default.
 * Invalid stored values fail closed (caller must not create a commission).
 * Never accepts a client-supplied amount.
 */
export async function resolveAffiliateCommissionCents(
  db: { prepare: Function } | Env['DB'],
): Promise<{ ok: true } & ResolvedAffiliateCommission | { ok: false; error: string }> {
  const raw = await getAppConfig(db as any, AFFILIATE_COMMISSION_CENTS_KEY)
  if (raw == null || String(raw).trim() === '') {
    return { ok: true, amountCents: DEFAULT_AFFILIATE_COMMISSION_CENTS, configured: false }
  }
  const parsed = parseAffiliateCommissionCents(raw)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  return { ok: true, amountCents: parsed.amountCents, configured: true }
}

/** Public program facts. No secrets, no "configured" flag, no Stripe ids. */
export function publicAffiliateProgram(amountCents: number) {
  return {
    commission_cents: amountCents,
    hold_days: AFFILIATE_HOLD_DAYS,
    qualifies: 'paid_pro_membership' as const,
  }
}

export async function saveAffiliateCommissionCents(
  db: Env['DB'],
  amountCents: number,
): Promise<ParsedAffiliateCommission> {
  const parsed = parseAffiliateCommissionCents(amountCents)
  if (!parsed.ok) return parsed
  await setAppConfig(db, AFFILIATE_COMMISSION_CENTS_KEY, String(parsed.amountCents))
  return parsed
}
