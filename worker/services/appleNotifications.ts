// Phase 2 (prepared for Phase 3): App Store Server Notifications V2 intake.
//
// The endpoint verifies Apple's signed payload end to end (JWS + certificate
// chain anchored at a configured trusted root), translates each notification
// into the unified subscription vocabulary, and lands it through
// subscriptionEvents — the same doorway every rail uses. What Phase 3 adds:
// Apple's real root CA key in configuration, the App Store Connect product,
// StoreKit purchase flow in the app (which sets appAccountToken to the
// WorkinPros user id so purchases link to accounts), and sandbox testing.

import type { Env } from '../types'
import { getPaymentPeriodOwnerByExternalSubscriptionId, getSubscriptionByExternalId, getUserById, notificationExistsWithPayloadValue, setMembershipCancelFlagByExternalId, setPendingPlanChange } from '../db/queries'
import { verifyJwsEs256Chain } from './jws'
import { applyPaidPeriod, applyRailRefund, applyRailStatus } from './subscriptionEvents'
import { createNotification } from './notify'
import { isProductionEnv } from './stripe'

export type AppleConfig = {
  bundleId: string
  roots: string[]
  environment: string | null
  proProductId: string | null
  proAnnualProductId: string | null
  realtorProductId: string | null
}

export function appleConfig(env: Env): AppleConfig {
  return {
    bundleId: env.APPLE_BUNDLE_ID || 'com.workinpros.app',
    roots: (env.APPLE_ROOT_SPKI_B64 || '').split(',').map((s) => s.trim()).filter(Boolean),
    environment: env.APPLE_ENVIRONMENT || null,
    proProductId: env.APPLE_PRO_PRODUCT_ID || null,
    proAnnualProductId: env.APPLE_PRO_ANNUAL_PRODUCT_ID || null,
    realtorProductId: env.APPLE_REALTOR_PRODUCT_ID || null,
  }
}

export type AppleNotificationResult = {
  handled: boolean
  reason?: string
  actions?: string[]
}

export function msToIso(ms: unknown): string | null {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return null
  return new Date(n).toISOString().replace(/\.\d+Z$/, '.000Z')
}

/** Apple prices arrive in milliunits (9990 = $9.99). Absent price = 0 (e.g. a
 *  free trial) — the commission gate requires a real payment, membership
 *  still activates. */
export function applePriceToCents(price: unknown): number {
  const n = Number(price)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n / 10)
}

export function planForProduct(productId: unknown, cfg: AppleConfig): string | null {
  const id = String(productId || '')
  if (!id) return null
  if (cfg.realtorProductId && id === cfg.realtorProductId) return 'realtor_monthly'
  if (cfg.proAnnualProductId && id === cfg.proAnnualProductId) return 'pro_annual'
  if (cfg.proProductId && id === cfg.proProductId) return 'pro_monthly'
  if (!cfg.proProductId && !cfg.proAnnualProductId && !cfg.realtorProductId) {
    if (id.toLowerCase().includes('realtor')) return 'realtor_monthly'
    if (id.toLowerCase().includes('annual')) return 'pro_annual'
    if (id.toLowerCase().includes('pro')) return 'pro_monthly'
  }
  return null
}

async function resolveUserId(env: Env, txn: any): Promise<string | null> {
  const token = String(txn?.appAccountToken || '').trim()
  if (token) {
    const user = await getUserById(env.DB, token).catch(() => null)
    if (user) return user.id
  }
  const originalId = String(txn?.originalTransactionId || '').trim()
  if (originalId) {
    const sub = await getSubscriptionByExternalId(env.DB, 'apple', originalId).catch(() => null)
    if (sub) return sub.user_id as string
    // p453 (audit 222): the membership row may have been re-railed by a
    // later web purchase — the payment-period ledger still names the
    // Apple subscription's owner, so the notice can land.
    const owner = await getPaymentPeriodOwnerByExternalSubscriptionId(env.DB, 'apple', originalId).catch(() => null)
    if (owner) return owner
  }
  return null
}

export async function applyAppleEvent(
  env: Env, notificationType: string, subtype: string | null, txn: any, cfg: AppleConfig,
  renewal: any = null,
): Promise<AppleNotificationResult> {
  // Billing grace period (signedRenewalInfo): Apple keeps service on
  // until this instant while it retries the card.
  const graceEnd = msToIso(renewal?.gracePeriodExpiresDate)
  const originalId = String(txn?.originalTransactionId || '')
  const transactionId = String(txn?.transactionId || '')

  switch (notificationType) {
    case 'SUBSCRIBED':
    case 'DID_RENEW': {
      const userId = await resolveUserId(env, txn)
      if (!userId) return { handled: false, reason: 'unknown_user' }
      const plan = planForProduct(txn?.productId, cfg)
      if (!plan) return { handled: false, reason: 'unknown_product' }
      if (!transactionId || !originalId) return { handled: false, reason: 'missing_transaction_ids' }
      const res = await applyPaidPeriod(env, {
        userId,
        source: 'apple',
        externalSubscriptionId: originalId,
        externalPaymentId: transactionId,
        plan,
        amountCents: applePriceToCents(txn?.price),
        periodStart: msToIso(txn?.purchaseDate),
        periodEnd: msToIso(txn?.expiresDate),
        environment: typeof txn?.environment === 'string' ? txn.environment : null,
      })
      return {
        handled: true,
        actions: [
          res.duplicate ? 'duplicate_payment' : 'paid_period',
          res.commission.created ? 'commission_created' : `commission_skipped:${res.commission.reason || 'unknown'}`,
        ],
      }
    }
    case 'DID_FAIL_TO_RENEW': {
      // p362: the event names its period, so a delayed failure for an old
      // period moves nothing (and notifies nobody) once a later period paid.
      // Dec 16: inside a billing grace period the membership stays on
      // until Apple's grace end; only a failure with no live grace is
      // past_due. The owner is told either way (below).
      const inGrace = !!graceEnd && graceEnd > new Date().toISOString()
      const applied = await applyRailStatus(env, {
        source: 'apple', externalSubscriptionId: originalId,
        status: inGrace ? 'active' : 'past_due',
        periodEnd: inGrace ? graceEnd : msToIso(txn?.expiresDate),
      })
      if (!applied) return { handled: true, actions: ['stale_period'] }
      // Tell the owner — once per failed period. Apple can re-deliver
      // this notification, so dedupe on the subscription + period key,
      // the same rule the Stripe invoice.payment_failed path uses.
      // Best-effort: a notification must never break the webhook.
      try {
        const sub = originalId
          ? await getSubscriptionByExternalId(env.DB, 'apple', originalId).catch(() => null)
          : null
        if (sub?.user_id) {
          const failKey = `apple:${originalId}:${String(txn?.expiresDate || transactionId || '')}`
          const already = await notificationExistsWithPayloadValue(
            env.DB, sub.user_id, 'payment_failed', 'invoice_id', failKey,
          )
          if (!already) {
            await createNotification(env, sub.user_id, 'payment_failed', {
              invoice_id: failKey, source: 'apple',
            })
          }
        }
      } catch { /* best-effort */ }
      return { handled: true, actions: [inGrace ? 'grace_period' : 'past_due'] }
    }
    case 'GRACE_PERIOD_EXPIRED': {
      // The row's period end is the grace end, so name THAT period or
      // the stale-period guard would refuse its own expiry.
      const applied = await applyRailStatus(env, {
        source: 'apple', externalSubscriptionId: originalId, status: 'past_due',
        periodEnd: graceEnd ?? msToIso(txn?.expiresDate),
      })
      return { handled: true, actions: [applied ? 'past_due' : 'stale_period'] }
    }
    case 'EXPIRED': {
      const applied = await applyRailStatus(env, { source: 'apple', externalSubscriptionId: originalId, status: 'canceled', periodEnd: msToIso(txn?.expiresDate) })
      return { handled: true, actions: [applied ? 'expired' : 'stale_period'] }
    }
    case 'DID_CHANGE_RENEWAL_STATUS': {
      // p362: flag only, for this event's period. Reading the status and
      // writing it back could revert a status change that landed between
      // the two, and an old period's flag must not move a later one.
      if (originalId) {
        await setMembershipCancelFlagByExternalId(
          env.DB, 'apple', originalId,
          subtype === 'AUTO_RENEW_DISABLED' ? 1 : 0,
          msToIso(txn?.expiresDate),
        )
      }
      return { handled: true, actions: ['renewal_status'] }
    }
    case 'REFUND': {
      if (!transactionId) return { handled: false, reason: 'missing_transaction_ids' }
      const reversed = await applyRailRefund(env, {
        source: 'apple', externalPaymentId: transactionId,
        externalSubscriptionId: originalId, periodEnd: msToIso(txn?.expiresDate),
      })
      return { handled: true, actions: [reversed ? 'commission_reversed' : 'no_commission_to_reverse'] }
    }
    case 'REVOKE': {
      if (transactionId) {
        await applyRailRefund(env, {
          source: 'apple', externalPaymentId: transactionId,
          externalSubscriptionId: originalId, periodEnd: msToIso(txn?.expiresDate),
        })
      }
      // A revoke of the current period cancels at once, as before; one
      // naming an older period cannot cancel a later paid period.
      const applied = await applyRailStatus(env, {
        source: 'apple', externalSubscriptionId: originalId, status: 'canceled',
        periodEnd: msToIso(txn?.expiresDate),
      })
      return { handled: true, actions: [applied ? 'revoked' : 'stale_period'] }
    }
    case 'REFUND_REVERSED': {
      // p453 (audit 237): Apple undid a refund — the payment is good
      // again. Clear the refund tombstone first (it would block the
      // re-landing forever), then land the period through the doorway.
      if (!transactionId || !originalId) return { handled: false, reason: 'missing_transaction_ids' }
      try {
        await env.DB.prepare(
          'DELETE FROM billing_refund_tombstones WHERE source = ? AND external_payment_id = ?',
        ).bind('apple', transactionId).run()
      } catch { /* pre-0104 schema */ }
      const userId = await resolveUserId(env, txn)
      if (!userId) return { handled: false, reason: 'unknown_user' }
      const plan = planForProduct(txn?.productId, cfg)
      if (!plan) return { handled: false, reason: 'unknown_product' }
      const res = await applyPaidPeriod(env, {
        userId,
        source: 'apple',
        externalSubscriptionId: originalId,
        externalPaymentId: transactionId,
        plan,
        amountCents: applePriceToCents(txn?.price),
        periodStart: msToIso(txn?.purchaseDate),
        periodEnd: msToIso(txn?.expiresDate),
        environment: typeof txn?.environment === 'string' ? txn.environment : null,
      })
      return { handled: true, actions: ['refund_reversed', res.commission.created ? 'commission_created' : 'commission_skipped'] }
    }
    case 'RENEWAL_EXTENDED': {
      // p453 (audit 237): Apple extended the current period (e.g. a
      // support-granted extension) — the membership end moves with it.
      const applied = await applyRailStatus(env, {
        source: 'apple', externalSubscriptionId: originalId, status: 'active',
        periodEnd: msToIso(txn?.expiresDate),
      })
      return { handled: true, actions: [applied ? 'renewal_extended' : 'stale_period'] }
    }
    case 'DID_CHANGE_RENEWAL_PREF': {
      // p453 (audit 237): the member chose a different plan for the
      // next renewal in Apple settings — show it as the pending switch,
      // the same display a web-scheduled switch gets.
      const plan = planForProduct(renewal?.autoRenewPlanId, cfg)
      const userId = await resolveUserId(env, txn)
      if (plan && userId) {
        await setPendingPlanChange(env.DB, userId, plan, msToIso(txn?.expiresDate))
      }
      return { handled: true, actions: ['renewal_pref'] }
    }
    default:
      // TEST, CONSUMPTION_REQUEST, PRICE_INCREASE, …
      // Acknowledged without action.
      return { handled: true, actions: ['ignored'] }
  }
}

export async function handleAppleNotification(
  env: Env, body: { signedPayload?: string },
): Promise<AppleNotificationResult> {
  const cfg = appleConfig(env)
  if (!cfg.roots.length) return { handled: false, reason: 'not_configured' }
  if (!body?.signedPayload) return { handled: false, reason: 'missing_payload' }

  let payload: any
  try {
    payload = (await verifyJwsEs256Chain(body.signedPayload, cfg.roots)).payload
  } catch {
    return { handled: false, reason: 'invalid_signature' }
  }
  const data = payload?.data ?? {}
  if (data.bundleId && data.bundleId !== cfg.bundleId) return { handled: false, reason: 'bundle_mismatch' }
  // Same explicit gate as client verification: production Sandbox
  // notifications land only when TestFlight testing was turned on.
  const sandboxAllowed = data.environment === 'Sandbox' && isProductionEnv(env)
    && env.APPLE_ALLOW_SANDBOX_IN_PRODUCTION === 'true'
  if (cfg.environment && data.environment && data.environment !== cfg.environment && !sandboxAllowed) {
    return { handled: false, reason: 'environment_mismatch' }
  }
  if (!data.signedTransactionInfo) return { handled: false, reason: 'no_transaction' }

  let txn: any
  try {
    txn = (await verifyJwsEs256Chain(data.signedTransactionInfo, cfg.roots)).payload
  } catch {
    return { handled: false, reason: 'invalid_transaction_signature' }
  }
  let renewal: any = null
  if (data.signedRenewalInfo) {
    try {
      renewal = (await verifyJwsEs256Chain(data.signedRenewalInfo, cfg.roots)).payload
    } catch { renewal = null /* transaction alone still lands */ }
  }
  return applyAppleEvent(env, String(payload.notificationType || ''), payload.subtype ?? null, txn, cfg, renewal)
}
