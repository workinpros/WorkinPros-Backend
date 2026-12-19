// Affiliate wallet Phase 1: 30-day hold + pending/available balances.
// Integer cents only. No Stripe transfers or payouts live here.

export const AFFILIATE_HOLD_DAYS = 30
export const MS_PER_DAY = 86_400_000

export type CommissionWalletStatus =
  | 'pending'
  | 'available'
  | 'processing'
  | 'paid'
  | 'failed'
  | 'reversed'
  | 'canceled'

export type WalletBucket = 'pending' | 'available' | 'paid' | 'reversed' | 'other'

export function isoFromMs(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, '.000Z')
}

export function cents(n: unknown): number {
  const v = typeof n === 'number' ? n : Number(n)
  return Number.isInteger(v) ? v : 0
}

/** Explicit release timestamp: payment/created time + hold days. Server clock only. */
export function commissionReleaseAt(
  fromIso: string,
  holdDays: number = AFFILIATE_HOLD_DAYS,
  nowMs: number = Date.now(),
): string {
  const start = Date.parse(fromIso)
  const base = Number.isFinite(start) ? start : nowMs
  return isoFromMs(base + holdDays * MS_PER_DAY)
}

export function isHoldExpired(releaseAt: string | null | undefined, nowMs: number): boolean {
  if (!releaseAt) return false
  const t = Date.parse(releaseAt)
  if (!Number.isFinite(t)) return false
  return t <= nowMs
}

export function holdUntilIso(row: {
  release_at?: string | null
  payment_at?: string | null
  created_at?: string | null
  hold_days?: number | null
}, nowMs: number): string | null {
  if (row.release_at) return row.release_at
  const from = row.payment_at || row.created_at
  if (!from) return null
  return commissionReleaseAt(from, row.hold_days || AFFILIATE_HOLD_DAYS, nowMs)
}

/**
 * Wallet bucket from stored row + server now.
 * Already-paid (legacy immediate Stripe transfers) stay paid — not available.
 * Reversed never becomes available.
 */
export function walletBucket(row: {
  status: string
  release_at?: string | null
  payment_at?: string | null
  created_at?: string | null
  hold_days?: number | null
}, nowMs: number): WalletBucket {
  const s = String(row.status || '')
  if (s === 'reversed' || s === 'canceled') return 'reversed'
  if (s === 'paid') return 'paid'
  if (s === 'failed' || s === 'processing') return 'other'
  if (s === 'available') return 'available'
  if (s === 'pending') {
    const until = holdUntilIso(row, nowMs)
    if (until && isHoldExpired(until, nowMs)) return 'available'
    return 'pending'
  }
  return 'other'
}

export function walletBalances(
  rows: Array<{
    status: string
    amount_cents: number
    release_at?: string | null
    payment_at?: string | null
    created_at?: string | null
    hold_days?: number | null
    billing_period_start?: string | null
  }>,
  nowMs: number,
) {
  let pending = 0
  let available = 0
  let paid = 0
  let reversed = 0
  let earned = 0
  for (const row of rows) {
    const amount = cents(row.amount_cents)
    const bucket = walletBucket(row, nowMs)
    if (bucket === 'pending') pending += amount
    else if (bucket === 'available') available += amount
    else if (bucket === 'paid') paid += amount
    else if (bucket === 'reversed') reversed += amount
    // #242: 'earned' counts only slices whose billing period has
    // begun — a yearly payment's future monthly slices exist as
    // rows on day one but are not earnings yet.
    const periodStart = row.billing_period_start ? Date.parse(row.billing_period_start) : NaN
    const begun = !Number.isFinite(periodStart) || periodStart <= nowMs
    if (bucket !== 'reversed' && begun) earned += amount
  }
  return {
    pending_cents: pending,
    available_cents: available,
    paid_cents: paid,
    reversed_cents: reversed,
    earned_cents: earned,
  }
}

export function applyRelease(
  row: { status: string; release_at?: string | null; payment_at?: string | null; created_at?: string | null; hold_days?: number | null },
  nowMs: number,
): { status: string; changed: boolean } {
  const s = String(row.status || '')
  if (s === 'reversed' || s === 'canceled' || s === 'paid' || s === 'available' || s === 'failed' || s === 'processing') {
    return { status: s, changed: false }
  }
  if (s !== 'pending') return { status: s, changed: false }
  const until = holdUntilIso(row, nowMs)
  if (!until || !isHoldExpired(until, nowMs)) return { status: 'pending', changed: false }
  return { status: 'available', changed: true }
}

export function applyReverse(row: { status: string }): { status: 'reversed'; changed: boolean } {
  const s = String(row.status || '')
  if (s === 'reversed' || s === 'canceled') return { status: 'reversed', changed: false }
  return { status: 'reversed', changed: true }
}

/** A completed affiliate payout stays paid. Do not claw it back or reverse its Transfer. */
export function completedPayoutIsLeftIntact(status: string): boolean {
  return String(status || '') === 'paid'
}

/**
 * Marks a processing commission whose charge was fully refunded after this payout
 * had already started a Stripe Transfer. The commission stays processing until the
 * Transfer succeeds (then it is paid) or fails (then it is reversed).
 */
export const REFUND_DURING_TRANSFER_REASON = 'refund_during_transfer'

/**
 * Stripe has been called, or this payout has recorded that the call is starting.
 * A frozen amount_cents alone is not an attempt: that value is saved when the
 * commissions are claimed, before any Transfer.
 */
export function payoutTransferAttempted(payout: {
  submitted_at?: string | null
  stripe_transfer_id?: string | null
} | null | undefined): boolean {
  return !!String(payout?.submitted_at || '').trim() || !!String(payout?.stripe_transfer_id || '').trim()
}

export function ledgerKeyCreated(invoiceId: string): string {
  return `comm-create:${invoiceId}`
}

export function ledgerKeyReleased(commissionId: string): string {
  return `comm-release:${commissionId}`
}

export function ledgerKeyReversed(commissionId: string): string {
  return `comm-reverse:${commissionId}`
}

/** One audit row when a refund or dispute hits a commission that was already paid out. */
export function ledgerKeyRefundAfterPayout(commissionId: string): string {
  return `comm-refund-after-payout:${commissionId}`
}

export function newPendingCommissionHold(paymentAtIso: string = isoFromMs(Date.now()), holdDays: number = AFFILIATE_HOLD_DAYS) {
  return {
    status: 'pending' as const,
    holdDays,
    paymentAt: paymentAtIso,
    releaseAt: commissionReleaseAt(paymentAtIso, holdDays),
  }
}
