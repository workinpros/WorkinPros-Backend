// Phase 2: the unified subscription doorway.
//
// Every payment rail (Stripe today; Apple next; Google later) describes what
// happened in the same words — a paid period, a status change, a refund, a
// dispute — and this module lands it on the ONE membership row per user, the
// shared payment-period ledger, and the ONE commission engine. Stripe keeps
// its proven webhook path for membership + commissions and additionally
// records here (recordStripePaidPeriod); new rails enter through
// applyPaidPeriod, which performs the full landing.

import type { Env } from '../types'
import {
  applyMembershipPayment, getPaymentPeriodByExternalPaymentId, getSubscription, getSubscriptionByStripeId,
  insertPaymentPeriodIfAbsent, recordBillingEvent, setMembershipStatusByExternalId, setSubscriptionRailInfo,
  type SubscriptionRail,
} from '../db/queries'
import {
  createCommissionForPaidSubscription, freezeCommissionForDisputeEvent,
  reverseCommissionForInvoice, settleDisputeForCommissions,
} from './repCommission'
import { shapeInvoiceForCommission } from './representative'
import { isLive } from './stripe'

export type { SubscriptionRail }

async function refundTombstoned(env: Env, source: string, paymentId: string): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      'SELECT 1 AS x FROM billing_refund_tombstones WHERE source = ? AND external_payment_id = ?',
    ).bind(source, paymentId).first<any>()
    return !!row
  } catch { return false /* pre-0104 schema */ }
}

export function paymentKeyFor(source: SubscriptionRail, externalPaymentId: string): string {
  return source === 'stripe' ? externalPaymentId : `${source}:${externalPaymentId}`
}

async function auditBillingEvent(env: Env, type: string, userId: string, detail: string): Promise<void> {
  try {
    await env.DB.prepare(
      'INSERT INTO billing_events (id, user_id, stripe_event_id, type, amount_cents, payload) VALUES (?, ?, NULL, ?, NULL, ?)',
    ).bind(crypto.randomUUID(), userId, type, detail.slice(0, 1000)).run()
  } catch { /* audit only */ }
}

export type PaidPeriodInput = {
  userId: string
  source: SubscriptionRail
  /** Store environment of the verified transaction ('Production' |
   * 'Sandbox'). Sandbox landings activate membership for testing but are
   * NOT real payments: they never create affiliate commissions and never
   * appear in customer payment history. */
  environment?: string | null
  externalSubscriptionId?: string | null
  externalPaymentId: string
  plan: string
  amountCents: number
  periodStart?: string | null
  periodEnd?: string | null
  cardFingerprint?: string | null
}

export type PaidPeriodResult = {
  duplicate: boolean
  periodId: string | null
  commission: { created: boolean; reason?: string }
}

/**
 * Full landing for a verified paid period from a non-Stripe rail:
 * record the period (duplicate payment ids stop here), keep exactly one
 * active membership, then run the shared commission doorway.
 */
export async function applyPaidPeriod(env: Env, input: PaidPeriodInput): Promise<PaidPeriodResult> {
  // Refund-first (Dec 16): a payment already refunded/revoked never
  // activates membership or earns commission when it lands late.
  if (await refundTombstoned(env, input.source, input.externalPaymentId)) {
    return { duplicate: true, periodId: null, commission: { created: false, reason: 'refunded_payment' } }
  }
  // Dec 16 account deletion: a store subscription the person kept
  // renewing after deleting is still ledgered below (real money, and
  // a refund must be able to land), but it never reactivates the
  // tombstone and never earns a commission on a deleted person.
  let accountDeleted = false
  try {
    const owner = await env.DB.prepare('SELECT deleted_at FROM users WHERE id = ?')
      .bind(input.userId).first<any>()
    accountDeleted = !!owner?.deleted_at
  } catch { /* partial schema in unit tests: no users table, no tombstone */ }
  const insertedId = await insertPaymentPeriodIfAbsent(env.DB, {
    userId: input.userId,
    source: input.source,
    externalSubscriptionId: input.externalSubscriptionId ?? null,
    externalPaymentId: input.externalPaymentId,
    plan: input.plan,
    amountCents: input.amountCents,
    periodStart: input.periodStart ?? null,
    periodEnd: input.periodEnd ?? null,
    cardFingerprint: input.cardFingerprint ?? null,
  })
  // p362: a duplicate is not proof the first landing finished. It may
  // have died between the ledger insert and the membership/commission
  // writes, and every retry used to stop here forever. The stored period
  // is re-landed idempotently instead: the commission engine dedupes on
  // the payment key, and the membership is only repaired when this period
  // is still the one that should be live (below), so replaying an old
  // transaction can never downgrade or reactivate a settled membership.
  let periodId = insertedId
  let stored: any = null
  if (!insertedId) {
    stored = await getPaymentPeriodByExternalPaymentId(env.DB, input.externalPaymentId)
    if (!stored || stored.user_id !== input.userId || stored.source !== input.source) {
      return { duplicate: true, periodId: null, commission: { created: false, reason: 'duplicate_payment' } }
    }
    periodId = String(stored.id)
  }
  const duplicate = !insertedId
  // On a repair the ledger row is the truth, not whatever a retry carries.
  const plan = duplicate ? String(stored.plan || input.plan) : input.plan
  const amountCents = duplicate ? Number(stored.amount_cents ?? input.amountCents) : input.amountCents
  const periodStart = duplicate ? (stored.period_start ?? null) : (input.periodStart ?? null)
  const periodEnd = duplicate ? (stored.period_end ?? null) : (input.periodEnd ?? null)
  const externalSubscriptionId = duplicate
    ? (stored.external_subscription_id ?? input.externalSubscriptionId ?? null)
    : (input.externalSubscriptionId ?? null)

  const before = await getSubscription(env.DB, input.userId).catch(() => null)
  // p453 (audit 213): while one rail owns a live paid period, a payment
  // from ANOTHER rail is real money and stays in the ledger above, but
  // it must not flip the membership row to its rail (the row used to
  // bounce Apple<->Stripe with every notice while both kept charging),
  // and it must not earn a second affiliate commission for the same
  // membership. The owning rail keeps the membership until its period
  // ends; after that, the other rail's next period lands normally.
  // Overlap is judged against the other rail's own LEDGER periods,
  // not the membership row's end date: the row's end may already have
  // been extended by an earlier overlap payment, and the other rail's
  // next disjoint period must still land (and earn) normally.
  let crossRailOverlap = false
  if (!duplicate && before && before.source && before.source !== input.source
    && before.status === 'active' && periodStart && periodEnd) {
    const otherRailPeriods = await env.DB.prepare(
      `SELECT period_start AS s, period_end AS e FROM subscription_payment_periods
       WHERE user_id = ? AND source != ? AND period_start IS NOT NULL AND period_end IS NOT NULL`,
    ).bind(input.userId, input.source).all<any>().catch(() => ({ results: [] as any[] }))
    crossRailOverlap = (otherRailPeriods.results ?? []).some(
      (p: any) => String(p.s) < periodEnd && periodStart < String(p.e),
    )
  }
  if (!duplicate && crossRailOverlap) {
    await auditBillingEvent(
      env, 'subscription.cross_rail_overlap', input.userId,
      `existing=${before.source}:${before.external_id || ''} incoming=${input.source}:${input.externalSubscriptionId || ''} payment=${input.externalPaymentId}`,
    )
  }

  // Land/repair the membership only when this period should still be
  // live: it ends in the future, and no later period (or a settled row
  // for this same period, e.g. a revoke) is already recorded. Dec 16:
  // a FRESH but delayed old period gets the same test as a duplicate
  // repair — it is ledgered, but it cannot downgrade, reactivate, or
  // re-rail a membership that already paid past it. A period with no
  // end (legacy callers) keeps the old unconditional landing only when
  // no period is recorded yet.
  const repairMembership = !accountDeleted && !crossRailOverlap && (periodEnd
    ? (periodEnd > new Date().toISOString() && (
      !before
      || !before.current_period_end
      || before.current_period_end < periodEnd
      || (before.current_period_end === periodEnd
        && before.status !== 'active' && before.status !== 'trialing'
        && before.status !== 'canceled' && before.status !== 'past_due')
    ))
    : !before?.current_period_end)
  if (repairMembership) {
    await applyMembershipPayment(env.DB, {
      userId: input.userId,
      plan,
      source: input.source,
      externalId: externalSubscriptionId || input.externalPaymentId,
      periodEnd,
      cardFingerprint: input.cardFingerprint ?? null,
    })
  }
  // p453 (audit 213): on a cross-rail overlap the member still PAID
  // for the incoming period — if it runs past the owning rail's end,
  // access extends to that later end. Only the end date moves: the
  // owning rail keeps the row (source, external id, plan and cancel
  // flags all stay exactly as they were).
  if (crossRailOverlap && periodEnd && before?.current_period_end
    && periodEnd > before.current_period_end) {
    await env.DB.prepare(
      'UPDATE subscriptions SET current_period_end = ?, updated_at = ? WHERE user_id = ?',
    ).bind(periodEnd, new Date().toISOString(), input.userId).run().catch(() => {})
  }

  const sandbox = input.environment === 'Sandbox'
  const commission = accountDeleted
    ? { created: false, reason: 'account_deleted' }
    : crossRailOverlap
    ? { created: false, reason: 'duplicate_period' }
    : sandbox
    ? { created: false, reason: 'sandbox_environment' }
    : await createCommissionForPaidSubscription(env, {
        providerId: input.userId,
        plan,
        amountPaidCents: amountCents,
        paymentKey: paymentKeyFor(input.source, input.externalPaymentId),
        paymentSource: input.source,
        periodStart,
        periodEnd,
        paymentPeriodId: periodId,
      })
  // Customer-facing payment history: a verified paid period on a store
  // rail is a real financial transaction, recorded exactly once (the
  // dedupe above gates repeats). Stripe records its own invoice events
  // through its webhook and never passes through here. Sandbox periods
  // are test transactions, not real payments, so they are not recorded.
  // Dec 16: keyed by the payment itself (the unique stripe_event_id
  // column carries the namespace), so a duplicate repair can fill a
  // missing row but never double one.
  // p453 (audit 235): a $0 period (a store free trial) is not a
  // payment — it must not write a "Paid $0" row into customer history.
  if (!sandbox && amountCents > 0) {
    try {
      await recordBillingEvent(env.DB, {
        user_id: input.userId, type: 'subscription.active', amount_cents: amountCents,
        stripe_event_id: `history:${input.source}:${input.externalPaymentId}`,
        // #235: the plan as it was for THIS payment, so history never
        // has to label an old payment with today's plan.
        payload: JSON.stringify({ plan }),
      })
    } catch { /* history is best-effort; the ledger row above is the record */ }
  }
  return { duplicate, periodId: duplicate ? null : periodId, commission }
}

/**
 * Stripe stays on its proven membership/commission path; this records the
 * same payment into the unified ledger and stamps the membership row with
 * its rail. Best-effort by design — a ledger hiccup must never fail a
 * Stripe webhook whose canonical writes already succeeded.
 */
export async function recordStripePaidPeriod(env: Env, invoiceObj: any, subId: string | null): Promise<void> {
  const invoice = shapeInvoiceForCommission(invoiceObj)
  if (!invoice.id || !subId) return
  const sub = await getSubscriptionByStripeId(env.DB, invoice.subscriptionId || subId)
  if (!sub) return

  let fingerprint: string | null = null
  const chargeId = typeof invoiceObj?.charge === 'string' ? invoiceObj.charge : null
  if (chargeId) fingerprint = await fetchStripeCardFingerprint(env, chargeId)

  const before = await getSubscription(env.DB, sub.user_id).catch(() => null)
  if (
    before && before.source && before.source !== 'stripe'
    && before.status === 'active'
    && before.current_period_end && before.current_period_end > new Date().toISOString()
  ) {
    await auditBillingEvent(
      env, 'subscription.cross_rail_overlap', sub.user_id,
      `existing=${before.source}:${before.external_id || ''} incoming=stripe:${subId} payment=${invoice.id}`,
    )
  }

  // p411: customer history lands HERE, in the one Stripe period doorway,
  // keyed by invoice id exactly as the webhook and /billing/confirm key
  // it. A held signup's webhooks arrive before the account exists, so the
  // webhook has no user to attach the first payment to; /auth/complete-
  // signup then records the same invoice through this function and the
  // history is no longer empty. Whichever of webhook, signup completion,
  // or confirm runs second hits the unique key and changes nothing. A $0
  // trial invoice is not a payment and records no history.
  if (invoice.amountPaid > 0) {
    await recordBillingEvent(env.DB, {
      user_id: sub.user_id, type: 'invoice.paid', amount_cents: invoice.amountPaid,
      stripe_event_id: 'history:stripe:' + invoice.id,
      payload: JSON.stringify({ plan: sub.plan }),
    })
  }
  await insertPaymentPeriodIfAbsent(env.DB, {
    userId: sub.user_id,
    source: 'stripe',
    externalSubscriptionId: subId,
    externalPaymentId: invoice.id,
    plan: sub.plan,
    amountCents: invoice.amountPaid,
    periodStart: invoice.periodStart,
    periodEnd: invoice.periodEnd,
    cardFingerprint: fingerprint,
  })
  // p453 (audit 213): the rail stamp follows the same rule as the
  // store doorway — a Stripe period must not re-rail a membership a
  // live Apple/Google period currently owns.
  if (!before || !before.source || before.source === 'stripe') {
    try {
      await setSubscriptionRailInfo(env.DB, sub.user_id, 'stripe', subId, fingerprint)
    } catch { /* rail stamp is bookkeeping */ }
  }
}

/** Status changes (past_due, canceled, expired) for non-Stripe rails. */
export async function applyRailStatus(
  env: Env,
  args: {
    source: SubscriptionRail
    externalSubscriptionId: string
    status: string
    periodEnd?: string | null
    cancelAtPeriodEnd?: number
  },
): Promise<boolean> {
  return setMembershipStatusByExternalId(
    env.DB, args.source, args.externalSubscriptionId, args.status,
    args.periodEnd ?? null, args.cancelAtPeriodEnd,
  )
}

/** A refund on any rail reverses through the one refund path. */
export async function applyRailRefund(
  env: Env,
  args: {
    source: SubscriptionRail; externalPaymentId: string; paymentIntentId?: string | null
    externalSubscriptionId?: string | null; periodEnd?: string | null
  },
): Promise<boolean> {
  // Tombstone first: if the paid period has not landed yet, this is
  // what stops it activating anything when it arrives.
  try {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO billing_refund_tombstones (source, external_payment_id) VALUES (?, ?)',
    ).bind(args.source, args.externalPaymentId).run()
  } catch { /* pre-0104 schema */ }
  const reversed = await reverseCommissionForInvoice(
    env, paymentKeyFor(args.source, args.externalPaymentId), args.paymentIntentId ?? null,
  )
  // A refund of the CURRENT period ends the membership now; the
  // period guard inside setMembershipStatusByExternalId keeps a
  // refund naming an older period from canceling a later paid one.
  const period = await getPaymentPeriodByExternalPaymentId(env.DB, args.externalPaymentId).catch(() => null)
  const externalId = args.externalSubscriptionId || period?.external_subscription_id
  const periodEnd = args.periodEnd ?? period?.period_end ?? null
  if (externalId && periodEnd) {
    await setMembershipStatusByExternalId(env.DB, args.source, String(externalId), 'canceled', periodEnd)
  }
  return reversed
}

export async function applyDisputeOpened(
  env: Env,
  args: { disputeId: string; invoiceId?: string | null; paymentIntentId?: string | null },
): Promise<{ linked: boolean; frozen: boolean }> {
  return freezeCommissionForDisputeEvent(env, args)
}

export async function applyDisputeClosed(
  env: Env,
  args: { disputeId: string; outcome: 'won' | 'lost'; invoiceId?: string | null; paymentIntentId?: string | null },
): Promise<{ settled: number; linked: boolean }> {
  return settleDisputeForCommissions(env, args)
}

/** Best-effort card fingerprint for fraud signals. Live Stripe only. */
export async function fetchStripeCardFingerprint(env: Env, chargeId: string): Promise<string | null> {
  try {
    if (!isLive(env) || !env.STRIPE_SECRET_KEY) return null
    if (!/^ch_[A-Za-z0-9]+$/.test(chargeId)) return null
    const res = await fetch(`https://api.stripe.com/v1/charges/${chargeId}`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null) as any
    const fp = data?.payment_method_details?.card?.fingerprint
    return typeof fp === 'string' && fp ? fp : null
  } catch {
    return null
  }
}
