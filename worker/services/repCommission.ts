// Apply Admin-configured commissions when a referred pro's subscription invoice is paid.
// Called from the existing Stripe webhook — never from the frontend. Amount comes from
// app_config affiliate_commission_cents (default $3). Never from the subscription price
// or a client request.
// Phase 1: record PENDING with a 30-day hold. Do not Transfer/pay out.

import type { Env } from '../types'
import {
  getCommissionByInvoice, getRepresentativeByUserId, getSubscriptionByStripeId, getUserById,
  insertCommission, insertLedgerEvent, listDuePendingCommissions, markCommissionAvailable,
  nowIso, claimCommissionReversedBeforeTransfer, listCommissionsByPaymentIntent, getRepresentativePayout,
  getRepresentativeCommission, markCommissionRefundDuringTransfer, deletePayoutItemsForPayout,
  releaseProcessingCommissions, updateRepresentativePayout, detachReversedCommission,
  freezeCommissionForDispute, unfreezeCommission, linkCommissionDispute, listCommissionsByDispute,
  listOverlappingCommissions, linkCommissionPaymentPeriod, listCommissionsByInvoicePrefix,
} from '../db/queries'
import {
  completedPayoutIsLeftIntact,
  ledgerKeyRefundAfterPayout,
  ledgerKeyReleased,
  ledgerKeyReversed,
  newPendingCommissionHold,
  REFUND_DURING_TRANSFER_REASON,
} from './affiliateLedger'
import {
  affiliateEarnsCommissions, isComplimentarySubscriptionId, platformShareCents, shapeInvoiceForCommission,
  shouldCreateCommission,
} from './representative'
import { resolveAffiliateCommissionCents } from './affiliateCommissionSetting'
import { createNotification } from './notify'

export type CommissionPaymentInput = {
  /** Stripe billing_reason for invoice payments ('subscription_create'
   *  | 'subscription_cycle' | 'subscription_update' | 'manual' | …).
   *  Store rails pass null — their payments are subscriptions by
   *  construction. */
  billingReason?: string | null
  /** The referred user who paid (the Pro). */
  providerId: string
  plan: string | null
  amountPaidCents: number
  /** Globally unique payment id: Stripe invoice id, or 'apple:<transactionId>' / 'google:<orderId>'. */
  paymentKey: string
  paymentSource: 'stripe' | 'apple' | 'google'
  paymentIntentId?: string | null
  periodStart?: string | null
  periodEnd?: string | null
  complimentary?: boolean
  paymentPeriodId?: string | null
}

/** Which rail a stored payment key belongs to (non-Stripe keys are prefixed). */
export function paymentSourceOfKey(paymentKey: string): string {
  if (paymentKey.startsWith('apple:')) return 'apple'
  if (paymentKey.startsWith('google:')) return 'google'
  return 'stripe'
}

/**
 * THE commission doorway for every rail (Phase 2). Same eligibility decision
 * the Stripe path has always made (shouldCreateCommission: attributed,
 * portal active, Pro role, pro_monthly plan, paid > 0, not complimentary),
 * same $3 admin setting, same 30-day hold — plus a cross-rail guard: if a
 * commission from a DIFFERENT rail already covers an overlapping period for
 * this Pro, this payment does not create a second one.
 */
/** Whole months a paid period covers (1 for monthly, 12 for annual). */
export function monthsCoveredForPeriod(periodStart?: string | null, periodEnd?: string | null): number {
  if (!periodStart || !periodEnd) return 1
  const start = Date.parse(periodStart)
  const end = Date.parse(periodEnd)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 1
  const months = Math.round((end - start) / (30.4375 * 86_400_000))
  return Math.min(12, Math.max(1, months))
}

function addMonthsIso(iso: string, months: number): string {
  const d = new Date(iso)
  d.setUTCMonth(d.getUTCMonth() + months)
  return d.toISOString().replace(/\.\d+Z$/, '.000Z')
}

export async function createCommissionForPaidSubscription(
  env: Env, input: CommissionPaymentInput,
): Promise<{ created: boolean; reason?: string; commissionId?: string }> {
  if (!input.paymentKey) return { created: false, reason: 'no_payment' }
  // p453 (audit 233): a MANUAL invoice (an admin- or API-created charge
  // that merely sits on the subscription) is not a subscription payment
  // — a $1 manual invoice must not earn the full $3 commission. Only
  // invoices Stripe raised for the subscription itself earn.
  if (input.billingReason && !['subscription_create', 'subscription_cycle', 'subscription_update'].includes(input.billingReason)) {
    return { created: false, reason: 'not_subscription_invoice' }
  }

  const months = monthsCoveredForPeriod(input.periodStart, input.periodEnd)
  if (months <= 1) {
    const existing = await getCommissionByInvoice(env.DB, input.paymentKey)
    if (existing) return { created: false, reason: 'duplicate_invoice' }
  }

  const provider = await getUserById(env.DB, input.providerId)
  if (!provider) return { created: false, reason: 'unknown_provider' }

  const representativeId = provider.referred_by_representative_id
  const rep = representativeId ? await getRepresentativeByUserId(env.DB, representativeId) : null
  const repUser = representativeId ? await getUserById(env.DB, representativeId) : null

  const setting = await resolveAffiliateCommissionCents(env.DB)
  if (!setting.ok) return { created: false, reason: 'invalid_commission_setting' }

  const decision = shouldCreateCommission({
    referredRole: provider.role,
    plan: input.plan,
    invoicePaidCents: input.amountPaidCents,
    invoiceId: input.paymentKey,
    alreadyCommissioned: false,
    representativeId,
    representativeActive: affiliateEarnsCommissions({
      representativeStatus: rep?.status,
      userRole: repUser?.role,
      userStatus: repUser?.status,
    }),
    complimentary: !!input.complimentary,
    commissionCents: setting.amountCents,
  })
  if (!decision.ok) return { created: false, reason: decision.reason }

  // A period longer than a month (an annual plan) earns the same $3 per
  // eligible month — never the whole year upfront. One commission row per
  // month, each with its own 30-day hold starting that month, keyed
  // '<paymentKey>', '<paymentKey>#m2', ... so a refund finds them all.
  let firstCommissionId: string | null = null
  let createdCount = 0
  for (let m = 0; m < months; m++) {
    const sliceStart = months === 1 ? (input.periodStart ?? null) : addMonthsIso(input.periodStart!, m)
    const sliceEnd = months === 1 ? (input.periodEnd ?? null)
      : (m === months - 1 ? input.periodEnd! : addMonthsIso(input.periodStart!, m + 1))
    const sliceKey = m === 0 ? input.paymentKey : `${input.paymentKey}#m${m + 1}`
    if (months > 1) {
      const dup = await getCommissionByInvoice(env.DB, sliceKey)
      if (dup) continue
    }
    if (sliceStart && sliceEnd) {
      try {
        const overlapping = await listOverlappingCommissions(env.DB, provider.id, sliceStart, sliceEnd)
        let blocked = false
        for (const row of overlapping) {
          const key = String(row.stripe_invoice_id || '')
          if (key === input.paymentKey || key.startsWith(`${input.paymentKey}#m`)) continue
          // Dec 16: ANY other commission covering this time blocks a
          // second one, same rail included (two overlapping Stripe
          // subscriptions must not pay the affiliate twice).
          blocked = true; break
        }
        if (blocked) {
          // p453 (audit 234): month 1 overlapping an existing
          // commission skips MONTH 1 only — it used to return here and
          // kill months 2–12 of a yearly payment with it.
          continue
        }
      } catch { /* cross-rail guard is best-effort against older schemas */ }
    }
    const sliceAmount = m === months - 1
      ? input.amountPaidCents - Math.round(input.amountPaidCents / months) * (months - 1)
      : Math.round(input.amountPaidCents / months)
    const platformCents = platformShareCents(sliceAmount, decision.amountCents)
    const hold = newPendingCommissionHold(months === 1 ? nowIso() : sliceStart!)
    const commissionId = await insertCommission(env.DB, {
      representativeId: representativeId!,
      serviceProviderId: provider.id,
      stripeInvoiceId: sliceKey,
      stripePaymentIntentId: input.paymentIntentId ?? null,
      amountCents: decision.amountCents,
      platformAmountCents: platformCents,
      status: hold.status,
      billingPeriodStart: sliceStart,
      billingPeriodEnd: sliceEnd,
      releaseAt: hold.releaseAt,
      holdDays: hold.holdDays,
      paymentAt: hold.paymentAt,
    })
    if (!commissionId) continue
    if (input.paymentPeriodId) {
      try { await linkCommissionPaymentPeriod(env.DB, commissionId, input.paymentPeriodId) } catch { /* link is audit */ }
    }
    if (!firstCommissionId) firstCommissionId = commissionId
    createdCount++
  }
  if (!createdCount) return { created: false, reason: 'duplicate_invoice' }
  // Tell the representative right away. This fires exactly once per
  // payment: a duplicate never reaches this point (the invoice guards
  // above return first). Best-effort — a notification must never break
  // commission recording.
  try {
    await createNotification(env, representativeId!, 'affiliate_commission_earned', {
      amount_cents: decision.amountCents * createdCount,
      payment_key: input.paymentKey,
    })
  } catch { /* best-effort */ }
  return { created: true, commissionId: firstCommissionId! }
}

export async function processPaidInvoiceForRepresentative(env: Env, invoiceObj: any): Promise<{ created: boolean; reason?: string }> {
  const invoice = shapeInvoiceForCommission(invoiceObj)
  if (!invoice.id || !invoice.subscriptionId) return { created: false, reason: 'no_subscription' }

  // No month-one early return (Dec 16): the doorway dedupes each
  // month slice, so a partial annual failure repairs months 2-12.
  const sub = await getSubscriptionByStripeId(env.DB, invoice.subscriptionId)
  if (!sub) return { created: false, reason: 'unknown_subscription' }

  const result = await createCommissionForPaidSubscription(env, {
    billingReason: invoice.billingReason,
    providerId: sub.user_id,
    plan: sub.plan,
    amountPaidCents: invoice.amountPaid,
    paymentKey: invoice.id,
    paymentSource: 'stripe',
    paymentIntentId: invoice.paymentIntentId,
    periodStart: invoice.periodStart,
    periodEnd: invoice.periodEnd,
    complimentary: isComplimentarySubscriptionId(sub.stripe_subscription_id),
  })
  return result.created ? { created: true } : { created: false, reason: result.reason }
}

async function resolveCommissionForPayment(
  env: Env, invoiceId?: string | null, paymentIntentId?: string | null,
): Promise<any | null> {
  let row = invoiceId ? await getCommissionByInvoice(env.DB, invoiceId) : null
  if (!row && paymentIntentId) {
    const matches = await listCommissionsByPaymentIntent(env.DB, paymentIntentId)
    if (matches.length > 1) {
      console.warn('[dispute] ambiguous payment_intent commission match count=%d', matches.length)
      return null
    }
    row = matches[0] ?? null
  }
  return row
}

/**
 * charge.dispute.created: link the dispute to its commission and freeze it
 * while unpaid (pending/available). Frozen rows cannot release, be claimed
 * for a payout, or count as available until the dispute settles.
 */
export async function freezeCommissionForDisputeEvent(
  env: Env,
  args: { disputeId: string; invoiceId?: string | null; paymentIntentId?: string | null },
): Promise<{ linked: boolean; frozen: boolean }> {
  if (!args.disputeId) return { linked: false, frozen: false }
  const row = await resolveCommissionForPayment(env, args.invoiceId, args.paymentIntentId)
  if (!row) return { linked: false, frozen: false }
  // An annual payment has one commission row per month — freeze them all.
  const siblings = await listCommissionsByInvoicePrefix(env.DB, String(row.stripe_invoice_id || '')).catch(() => [] as any[])
  const rows = siblings.length ? siblings : [row]
  let anyFrozen = false
  for (const r of rows) {
    try { await linkCommissionDispute(env.DB, r.id, args.disputeId) } catch { /* audit link */ }
    const frozen = await freezeCommissionForDispute(env.DB, r.id, args.disputeId)
    if (frozen) {
      anyFrozen = true
      await insertLedgerEvent(env.DB, {
        action: 'commission_dispute_frozen',
        representativeId: r.representative_id,
        commissionId: r.id,
        amountCents: r.amount_cents,
        idempotencyKey: `dispute-freeze:${args.disputeId}:${r.id}`,
        detail: `dispute=${args.disputeId} previous=${r.status}`,
      }).catch(() => false)
    }
  }
  return { linked: true, frozen: anyFrozen }
}

/**
 * charge.dispute.closed: won -> unfreeze (the commission resumes its normal
 * life); lost -> unfreeze + reverse through the exact refund path (unpaid
 * rows cancel; a paid row is left intact with a refund_after_payout entry).
 */
export async function settleDisputeForCommissions(
  env: Env,
  args: { disputeId: string; outcome: 'won' | 'lost'; invoiceId?: string | null; paymentIntentId?: string | null },
): Promise<{ settled: number; linked: boolean }> {
  if (!args.disputeId) return { settled: 0, linked: false }
  let rows = await listCommissionsByDispute(env.DB, args.disputeId)
  if (!rows.length) {
    // The open event predates freezing (or was missed): link now, then settle.
    const row = await resolveCommissionForPayment(env, args.invoiceId, args.paymentIntentId)
    if (row) {
      try { await linkCommissionDispute(env.DB, row.id, args.disputeId) } catch { /* audit link */ }
      const fresh = await getRepresentativeCommission(env.DB, row.id)
      if (fresh) rows = [fresh]
    }
  }
  let settled = 0
  const linked = rows.length > 0
  for (const row of rows) {
    if (!row) continue
    const wasFrozen = !!row.frozen_at
    if (wasFrozen) await unfreezeCommission(env.DB, row.id)
    if (args.outcome === 'won') {
      if (wasFrozen) {
        await insertLedgerEvent(env.DB, {
          action: 'commission_dispute_released',
          representativeId: row.representative_id,
          commissionId: row.id,
          amountCents: row.amount_cents,
          idempotencyKey: `dispute-release:${args.disputeId}:${row.id}`,
          detail: `dispute=${args.disputeId} outcome=won`,
        }).catch(() => false)
        settled++
      }
    } else {
      const reversed = await reverseCommissionForInvoice(env, row.stripe_invoice_id, row.stripe_payment_intent_id)
      if (reversed) settled++
    }
  }
  return { settled, linked }
}

async function recordRefundAfterPayout(env: Env, row: {
  id: string
  representative_id: string
  payout_id?: string | null
  amount_cents: number
  stripe_invoice_id?: string | null
}): Promise<boolean> {
  return insertLedgerEvent(env.DB, {
    action: 'refund_after_payout',
    representativeId: row.representative_id,
    commissionId: row.id,
    payoutId: row.payout_id ?? null,
    amountCents: row.amount_cents,
    idempotencyKey: ledgerKeyRefundAfterPayout(row.id),
    detail: `payout_left_intact previous=paid invoice=${row.stripe_invoice_id || ''}`,
  })
}

/**
 * A claimed payout that has not called Stripe yet cannot keep a reversed commission.
 * Fail that payout and return any other still-processing commissions to available.
 */
async function failUnattemptedPayoutAfterRefund(env: Env, userId: string, payoutId: string): Promise<void> {
  const payout = await getRepresentativePayout(env.DB, payoutId, userId)
  if (!payout || payout.status !== 'processing') return
  // A Transfer id means Stripe already returned a transfer. Do not fail that payout.
  // submitted_at alone is not enough: the reverse write won before that id existed.
  if (String(payout.stripe_transfer_id || '').trim()) return
  await deletePayoutItemsForPayout(env.DB, payoutId)
  await releaseProcessingCommissions(env.DB, userId, payoutId)
  await updateRepresentativePayout(env.DB, payoutId, userId, {
    status: 'failed',
    failure_reason: 'refunded_before_transfer',
  }, 'processing')
}

async function commitPreTransferRefund(env: Env, row: {
  id: string
  representative_id: string
  payout_id?: string | null
  amount_cents: number
  stripe_invoice_id?: string | null
  status: string
}): Promise<boolean> {
  await insertLedgerEvent(env.DB, {
    action: 'commission_reversed',
    representativeId: row.representative_id,
    commissionId: row.id,
    amountCents: row.amount_cents,
    idempotencyKey: ledgerKeyReversed(row.id),
    detail: `previous=${row.status} invoice=${row.stripe_invoice_id || ''}`,
  })
  if (row.payout_id) {
    await detachReversedCommission(env.DB, row.id, row.payout_id)
    await failUnattemptedPayoutAfterRefund(env, row.representative_id, row.payout_id)
  }
  return true
}

export async function reverseCommissionForInvoice(env: Env, invoiceId: string, paymentIntentId?: string | null): Promise<boolean> {
  // An annual payment created one commission per month ('<key>', '<key>#m2',
  // ...). A refund of that payment reverses every month it created.
  if (invoiceId) {
    const siblings = await listCommissionsByInvoicePrefix(env.DB, invoiceId).catch(() => [] as any[])
    if (siblings.length > 1) {
      let any = false
      for (const sibling of siblings) {
        if (await reverseOneCommission(env, sibling, paymentIntentId)) any = true
      }
      return any
    }
  }
  let row = invoiceId ? await getCommissionByInvoice(env.DB, invoiceId) : null
  if (!row && paymentIntentId) {
    const matches = await listCommissionsByPaymentIntent(env.DB, paymentIntentId)
    if (matches.length > 1) {
      console.warn('[refund] ambiguous payment_intent commission match count=%d', matches.length)
      return false
    }
    row = matches[0] ?? null
  }
  if (!row) return false
  return reverseOneCommission(env, row, paymentIntentId)
}

async function reverseOneCommission(env: Env, row: any, paymentIntentId?: string | null): Promise<boolean> {

  // Two attempts cover a Transfer that fails and restores the row between the
  // guarded reverse and the in-flight flag. Each reverse itself is one write.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (row.status === 'reversed' || row.status === 'canceled') return false
    // A completed payout is not clawed back. The commission stays paid, the Stripe
    // Transfer stays put, and the balance cannot go negative.
    if (completedPayoutIsLeftIntact(row.status)) {
      return recordRefundAfterPayout(env, row)
    }

    const claimed = await claimCommissionReversedBeforeTransfer(env.DB, row.id)
    if (claimed) return commitPreTransferRefund(env, row)

    const fresh = await getRepresentativeCommission(env.DB, row.id)
    if (!fresh) return false
    if (fresh.status === 'processing') {
      const marked = await markCommissionRefundDuringTransfer(env.DB, fresh.id, REFUND_DURING_TRANSFER_REASON)
      if (marked) return true
      const again = await getRepresentativeCommission(env.DB, row.id)
      if (!again) return false
      row = again
      continue
    }
    row = fresh
  }
  if (completedPayoutIsLeftIntact(row.status)) return recordRefundAfterPayout(env, row)
  return false
}

/** Phase 1: do not Transfer pending commissions. Stripe Transfer helpers remain for later phases. */
export async function payoutPendingCommissions(_env: Env, _representativeId: string): Promise<number> {
  return 0
}

/** Persist PENDING → AVAILABLE when release_at has passed. Idempotent. Does not send money. */
export async function releaseDueCommissions(
  env: Env, representativeId?: string, now: Date = new Date(),
): Promise<number> {
  const iso = now.toISOString().replace(/\.\d+Z$/, '.000Z')
  const due = await listDuePendingCommissions(env.DB, iso, representativeId)
  let n = 0
  const availableByRep = new Map<string, { totalCents: number; count: number }>()
  for (const row of due) {
    const updated = await markCommissionAvailable(env.DB, row.id, iso)
    if (!updated) continue
    await insertLedgerEvent(env.DB, {
      action: 'commission_released',
      representativeId: row.representative_id,
      commissionId: row.id,
      amountCents: row.amount_cents,
      idempotencyKey: ledgerKeyReleased(row.id),
      detail: `hold_until=${row.release_at}`,
    })
    const agg = availableByRep.get(row.representative_id) ?? { totalCents: 0, count: 0 }
    agg.totalCents += row.amount_cents
    agg.count++
    availableByRep.set(row.representative_id, agg)
    n++
  }
  // One notice per representative per run, covering only commissions this
  // run actually released (mark-before-notify: a rerun finds nothing
  // pending, so the notice can never repeat). Best-effort — a
  // notification must never break commission release.
  for (const [repId, agg] of availableByRep) {
    try {
      await createNotification(env, repId, 'affiliate_commission_available', {
        amount_cents: agg.totalCents,
        count: agg.count,
      })
    } catch { /* best-effort */ }
  }
  return n
}
