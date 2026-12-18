// Representative referral commission rules.
// Amounts are integer cents from the Admin setting. The frontend never chooses the commission.

import { DEFAULT_AFFILIATE_COMMISSION_CENTS, parseAffiliateCommissionCents } from './affiliateCommissionSetting'

/** @deprecated Use DEFAULT_AFFILIATE_COMMISSION_CENTS / Admin app_config. Kept as the unset default ($3). */
export const REP_COMMISSION_CENTS = DEFAULT_AFFILIATE_COMMISSION_CENTS
export const REP_COOKIE = 'pp_rep'
export const REP_COOKIE_MAX_AGE = 60 * 60 * 24 * 30
export const REP_CODE_PREFIX = 'REP'

/** Public /auth/register and public OAuth signup may mint these roles. Never admin. */
export const PUBLIC_REGISTER_ROLES = ['homeowner', 'pro', 'realtor', 'representative'] as const

export function isPublicRegisterRole(role: unknown): boolean {
  return typeof role === 'string' && (PUBLIC_REGISTER_ROLES as readonly string[]).includes(role)
}

export type CommissionStatus = 'pending' | 'available' | 'processing' | 'paid' | 'failed' | 'reversed' | 'canceled'
export type MembershipLabel = 'ACTIVE' | 'CANCELED' | 'NONE'

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function generateReferralCode(randomBytes: Uint8Array = crypto.getRandomValues(new Uint8Array(6))): string {
  let out = REP_CODE_PREFIX
  for (let i = 0; i < randomBytes.length; i++) {
    out += CODE_ALPHABET[randomBytes[i] % CODE_ALPHABET.length]
  }
  return out
}

export function normalizeReferralCode(raw: string | null | undefined): string {
  return String(raw || '').trim().toUpperCase()
}

export function referralUrl(origin: string, code: string): string {
  const base = origin.replace(/\/$/, '')
  return `${base}/signup?ref=${encodeURIComponent(normalizeReferralCode(code))}`
}

/**
 * /signup redirect query. A valid affiliate referral forces role=pro and keeps ref.
 * Any other visit keeps the previous rule: add mode=signup only when role is absent.
 */
export function signupLinkSearch(search: string, affiliateActive: boolean): string {
  const raw = search.startsWith('?') ? search.slice(1) : search
  const dest = new URLSearchParams(raw)
  if (affiliateActive) {
    dest.set('role', 'pro')
    dest.set('mode', 'signup')
  } else if (!dest.get('role')) {
    dest.set('mode', 'signup')
  }
  return dest.toString()
}

export function membershipFromSubscription(status: string | null | undefined): MembershipLabel {
  const s = String(status || '').toLowerCase()
  if (s === 'active' || s === 'trialing') return 'ACTIVE'
  if (!s) return 'NONE'
  return 'CANCELED'
}

/** Existing dashboard labels. Not a new membership system. */
export function referralTypeLabel(role: string | null | undefined): string {
  if (role === 'pro') return 'Service Provider'
  if (role === 'realtor') return 'Realtor'
  return 'Customer'
}

/**
 * Affiliate-facing referral row for GET /api/representative/me.
 * Name / role / membership only. Never email or referred-user Stripe IDs.
 */
export function affiliateReferralPublicView(row: {
  id: string
  referred_role: string
  created_at: string
  full_name?: string | null
  subscription_status?: string | null
}): {
  id: string
  name: string
  type: string
  referred_role: string
  date_referred: string
  membership: MembershipLabel
  referral_id: string
} {
  const type = referralTypeLabel(row.referred_role)
  const name = String(row.full_name || '').trim() || type
  return {
    id: row.id,
    name,
    type,
    referred_role: row.referred_role,
    date_referred: row.created_at,
    membership: row.referred_role === 'pro' ? membershipFromSubscription(row.subscription_status) : 'NONE',
    referral_id: row.id,
  }
}

export interface CommissionDecisionInput {
  referredRole: string
  plan: string | null | undefined
  invoicePaidCents: number
  invoiceId: string
  alreadyCommissioned: boolean
  representativeId: string | null | undefined
  representativeActive: boolean
  complimentary: boolean
  /** Authorized Admin commission in integer cents. Never a client/browser value. */
  commissionCents: number
}

/**
 * One eligibility rule for invoice commissions and new referral attribution.
 * Phase 1: the affiliate portal is universal, so ANY account with an active
 * portal qualifies — the earner's login role no longer matters (userRole is
 * accepted for call-site compatibility and ignored). The portal and the
 * account both have to be active: a banned, suspended, or disabled affiliate
 * does not qualify.
 */
export function affiliateEarnsCommissions(input: {
  representativeStatus?: string | null
  userRole?: string | null
  userStatus?: string | null
}): boolean {
  return input.representativeStatus === 'active'
    && input.userStatus === 'active'
}

export function shouldCreateCommission(input: CommissionDecisionInput): { ok: true; amountCents: number } | { ok: false; reason: string } {
  if (!input.invoiceId) return { ok: false, reason: 'missing_invoice' }
  if (input.alreadyCommissioned) return { ok: false, reason: 'duplicate_invoice' }
  if (!input.representativeId) return { ok: false, reason: 'not_attributed' }
  if (!input.representativeActive) return { ok: false, reason: 'representative_disabled' }
  if (input.referredRole !== 'pro') return { ok: false, reason: 'not_service_provider' }
  if (input.plan && input.plan !== 'pro_monthly' && input.plan !== 'pro_annual') return { ok: false, reason: 'not_pro_plan' }
  if (input.complimentary) return { ok: false, reason: 'complimentary' }
  if (!Number.isInteger(input.invoicePaidCents) || input.invoicePaidCents <= 0) {
    return { ok: false, reason: 'unpaid_invoice' }
  }
  const amount = parseAffiliateCommissionCents(input.commissionCents)
  if (!amount.ok) return { ok: false, reason: 'invalid_commission_setting' }
  // Subscription price (invoicePaidCents) never becomes the commission.
  return { ok: true, amountCents: amount.amountCents }
}

export function platformShareCents(invoicePaidCents: number, commissionCents: number): number {
  return Math.max(0, invoicePaidCents - commissionCents)
}

export function canMarkCommissionPaid(opts: {
  connectOnboarded: boolean
  status: CommissionStatus
}): boolean {
  if (!opts.connectOnboarded) return false
  return opts.status === 'pending' || opts.status === 'processing' || opts.status === 'failed'
}

export function viewerOwnsRepresentative(viewerId: string, representativeUserId: string): boolean {
  return viewerId === representativeUserId
}

/** Same person must not earn a commission on their own signup. */
export function isAffiliateSelfReferral(
  user: { id: string; email?: string | null },
  rep: { user_id: string; email?: string | null },
): boolean {
  if (user.id && user.id === rep.user_id) return true
  const userEmail = String(user.email || '').trim().toLowerCase()
  const repEmail = String(rep.email || '').trim().toLowerCase()
  return !!userEmail && !!repEmail && userEmail === repEmail
}

/** Stripe also emits charge.refunded for a partial refund. Reverse only a full refund. */
export function chargeRefundReversesCommission(charge: {
  refunded?: boolean
  amount?: number | null
  amount_refunded?: number | null
}): boolean {
  if (charge.refunded === true) return true
  const amount = Number(charge.amount)
  const refunded = Number(charge.amount_refunded)
  if (!Number.isInteger(amount) || amount <= 0) return false
  if (!Number.isInteger(refunded)) return false
  return refunded >= amount
}

function stripeObjectId(value: unknown): string | null {
  if (typeof value === 'string') {
    const id = value.trim()
    return id || null
  }
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') {
    const id = (value as { id: string }).id.trim()
    return id || null
  }
  return null
}

/**
 * Basil removed Charge.invoice and Invoice.payment_intent. Invoice Payments is the
 * link: one PaymentIntent must point at exactly one invoice, or this returns null.
 */
export function invoiceIdFromInvoicePayments(payload: unknown, paymentIntentId: string): string | null {
  const want = String(paymentIntentId || '').trim()
  if (!want.startsWith('pi_')) return null
  if (!payload || typeof payload !== 'object') return null
  const body = payload as { data?: unknown; has_more?: unknown }
  if (body.has_more === true) return null
  if (!Array.isArray(body.data)) return null
  const invoices = new Set<string>()
  for (const row of body.data) {
    if (!row || typeof row !== 'object') continue
    const payment = (row as { payment?: { type?: unknown; payment_intent?: unknown } }).payment
    if (!payment || payment.type !== 'payment_intent') continue
    if (stripeObjectId(payment.payment_intent) !== want) continue
    const invoice = stripeObjectId((row as { invoice?: unknown }).invoice)
    if (!invoice || !invoice.startsWith('in_')) continue
    invoices.add(invoice)
  }
  if (invoices.size !== 1) return null
  return [...invoices][0]
}

/**
 * Charge.invoice wins when Stripe still sends it. Otherwise the PaymentIntent is
 * resolved through Invoice Payments. Never picks a commission by recency.
 */
export async function resolveRefundCommissionLink(
  charge: { invoice?: unknown; payment_intent?: unknown },
  lookupInvoiceId: (paymentIntentId: string) => Promise<string | null>,
): Promise<{ invoiceId: string; paymentIntentId: string | null }> {
  const rawPi = stripeObjectId(charge?.payment_intent)
  const paymentIntentId = rawPi && rawPi.startsWith('pi_') ? rawPi : null
  const direct = stripeObjectId(charge?.invoice)
  if (direct && direct.startsWith('in_')) {
    return { invoiceId: direct, paymentIntentId }
  }
  if (!paymentIntentId) return { invoiceId: '', paymentIntentId: null }
  const lookedUp = await lookupInvoiceId(paymentIntentId)
  const invoiceId = lookedUp && lookedUp.startsWith('in_') ? lookedUp : ''
  return { invoiceId, paymentIntentId }
}

function paymentIntentIdsFromInvoicePayments(payments: unknown): string[] {
  const data = payments && typeof payments === 'object'
    ? (payments as { data?: unknown }).data
    : null
  if (!Array.isArray(data)) return []
  const ids = new Set<string>()
  for (const row of data) {
    if (!row || typeof row !== 'object') continue
    const payment = (row as { payment?: { type?: unknown; payment_intent?: unknown } }).payment
    if (!payment || payment.type !== 'payment_intent') continue
    const id = stripeObjectId(payment.payment_intent)
    if (id && id.startsWith('pi_')) ids.add(id)
  }
  return [...ids]
}

function paymentIntentIdFromInvoice(obj: any): string | null {
  const direct = stripeObjectId(obj?.payment_intent)
  if (direct && direct.startsWith('pi_')) return direct
  const fromPayments = paymentIntentIdsFromInvoicePayments(obj?.payments)
  if (fromPayments.length === 1) return fromPayments[0]
  if (fromPayments.length > 1) return null
  const secret = obj?.confirmation_secret?.client_secret
  if (typeof secret !== 'string') return null
  const match = secret.match(/^(pi_[A-Za-z0-9]+)_secret_/)
  return match ? match[1] : null
}

export interface InvoiceCommissionFields {
  id: string
  subscriptionId: string | null
  paymentIntentId: string | null
  amountPaid: number
  billingReason: string | null
  periodStart: string | null
  periodEnd: string | null
}

export function shapeInvoiceForCommission(obj: any): InvoiceCommissionFields {
  const sub = obj?.subscription
  const parentSub = obj?.parent?.subscription_details?.subscription
  const period = obj?.lines?.data?.[0]?.period
  const periodStartUnix = period?.start ?? obj?.period_start
  const periodEndUnix = period?.end ?? obj?.period_end
  const subscriptionId = typeof sub === 'string'
    ? sub
    : sub?.id
      ? String(sub.id)
      : typeof parentSub === 'string'
        ? parentSub
        : parentSub?.id
          ? String(parentSub.id)
          : null
  return {
    id: String(obj?.id || ''),
    subscriptionId,
    paymentIntentId: paymentIntentIdFromInvoice(obj),
    amountPaid: Number(obj?.amount_paid ?? 0) || 0,
    billingReason: obj?.billing_reason ? String(obj.billing_reason) : null,
    periodStart: unixToIso(periodStartUnix),
    periodEnd: unixToIso(periodEndUnix),
  }
}

function unixToIso(n: unknown): string | null {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return null
  return new Date(v * 1000).toISOString().replace(/\.\d+Z$/, '.000Z')
}

export function isComplimentarySubscriptionId(id?: string | null): boolean {
  return !!id && id.startsWith('sub_stub_comp_')
}

export function cookieHeader(code: string, secure: boolean): string {
  const v = encodeURIComponent(normalizeReferralCode(code))
  return `${REP_COOKIE}=${v}; Path=/; Max-Age=${REP_COOKIE_MAX_AGE}; SameSite=Lax; HttpOnly${secure ? '; Secure' : ''}`
}
