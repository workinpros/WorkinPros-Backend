// Soft-deprecated: job escrow / Connect job charges are retired.
// Stripe is subscriptions only. Job money is peer-to-peer in Messages
// (Venmo / Zelle / Cash App / PayPal / Apple Pay).
//
// prepare/reopen/confirm are stubs so accidental imports cannot create new escrow.
// refundJobPayment still refunds LEGACY captured booking_payments (admin ban/cancel).

import type { Env } from '../types'
import { hasStripe } from './stripe'
import { upsertBookingPayment, getBookingPayment } from '../db/queries'

export const PLATFORM_FEE_BPS = 1000 // 10% (legacy ledger math only)

const RETIRED =
  'Job escrow is retired. Pay via Venmo, Zelle, Cash App, PayPal, or Apple Pay in Messages.'

async function stripeForm(env: Env, path: string, params: Record<string, string>): Promise<any> {
  const body = new URLSearchParams(params)
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  const data = await res.json() as any
  if (!res.ok) throw new Error(data?.error?.message || 'Stripe request failed')
  return data
}

export interface JobPaymentPrepareResult {
  live: boolean
  captured?: boolean
  requires_payment?: boolean
  client_secret?: string
  publishable_key?: string
  payment_intent_id?: string
  amount_cents: number
  platform_fee_cents: number
}

export function platformFee(amountCents: number): number {
  return Math.round(amountCents * PLATFORM_FEE_BPS / 10_000)
}

/** @deprecated Never creates escrow — throws so callers cannot reintroduce charges. */
export async function prepareJobPayment(
  _env: Env, _db: D1Database,
  opts: { bookingId: string; homeownerId: string; amountCents: number },
): Promise<JobPaymentPrepareResult> {
  void opts
  throw new Error(RETIRED)
}

/** @deprecated Never creates escrow. */
export async function reopenJobPayment(
  _env: Env, _db: D1Database,
  opts: { bookingId: string; homeownerId: string; amountCents: number },
): Promise<JobPaymentPrepareResult> {
  void opts
  throw new Error(RETIRED)
}

/** @deprecated No-op — webhooks must not mark job escrow captured. */
export async function confirmJobPayment(
  _env: Env, _db: D1Database, _bookingId: string, _paymentIntentId?: string,
): Promise<boolean> {
  return false
}

/**
 * Refund a LEGACY captured booking payment (pre-retirement escrow rows only).
 * Returns false when there is nothing to refund.
 */
export async function refundJobPayment(
  env: Env, db: D1Database, bookingId: string,
): Promise<{ refunded: boolean; amount_cents: number; reason?: string }> {
  const p = await getBookingPayment(db, bookingId)
  if (!p || p.charge_status !== 'captured') {
    return { refunded: false, amount_cents: 0, reason: 'no_captured_payment' }
  }
  if (p.payout_status === 'released') {
    return { refunded: false, amount_cents: 0, reason: 'already_released' }
  }

  if (!hasStripe(env) || !p.stripe_payment_intent_id) {
    await upsertBookingPayment(db, {
      booking_id: bookingId, amount_cents: p.amount_cents, platform_fee_cents: p.platform_fee_cents,
      status: 'refunded', charge_status: 'refunded', payout_status: 'none',
      refunded_at: new Date().toISOString(),
    })
    return { refunded: true, amount_cents: p.amount_cents }
  }

  const refund = await stripeForm(env, 'refunds', {
    payment_intent: p.stripe_payment_intent_id,
    'metadata[booking_id]': bookingId,
  })
  await upsertBookingPayment(db, {
    booking_id: bookingId, amount_cents: p.amount_cents, platform_fee_cents: p.platform_fee_cents,
    status: 'refunded', charge_status: 'refunded', payout_status: 'none',
    stripe_refund_id: refund.id, refunded_at: new Date().toISOString(),
  })
  return { refunded: true, amount_cents: p.amount_cents }
}
