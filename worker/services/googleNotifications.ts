// Google Play Real-time Developer Notifications intake (Pub/Sub push).
//
// Google's notices are hints, not truth: the push body names a purchase
// token and an event type, and this handler re-reads the subscription
// from the Play Developer API before landing anything — a notice alone
// can never create money, it can only point at a real purchase Google
// confirms. Everything lands through subscriptionEvents, the same
// doorway every rail uses, which dedupes by payment id, so duplicated
// or out-of-order notices are safe. Mirrors appleNotifications.ts.

import type { Env } from '../types'
import {
  getPaymentPeriodOwnerByExternalSubscriptionId, getSubscriptionByExternalId, notificationExistsWithPayloadValue,
  setMembershipCancelFlagByExternalId,
} from '../db/queries'
import { applyPaidPeriod, applyRailRefund, applyRailStatus } from './subscriptionEvents'
import { createNotification } from './notify'
import {
  fetchGoogleSubscription, googleConfig, googleTxnFromApiPurchase, type GoogleConfig,
} from './googleTransactions'

export type GoogleNotificationResult = {
  handled: boolean
  reason?: string
  actions?: string[]
}

// Real-time Developer Notification subscriptionNotification types.
const RTDN = {
  RECOVERED: 1,
  RENEWED: 2,
  CANCELED: 3,
  PURCHASED: 4,
  ON_HOLD: 5,
  IN_GRACE_PERIOD: 6,
  RESTARTED: 7,
  REVOKED: 12,
  EXPIRED: 13,
} as const

async function resolveOwnerUserId(env: Env, purchaseToken: string): Promise<string | null> {
  const sub = await getSubscriptionByExternalId(env.DB, 'google', purchaseToken).catch(() => null)
  if (sub) return sub.user_id as string
  // The membership row may have been re-railed by a later purchase on
  // another rail — the payment-period ledger still names the owner.
  const owner = await getPaymentPeriodOwnerByExternalSubscriptionId(env.DB, 'google', purchaseToken).catch(() => null)
  return owner ?? null
}

/** Fetch Google's current truth for the token and translate it. A lookup
 *  failure is retryable (Google redelivers); a purchase Google says is
 *  not a live period cannot land through a money event. */
async function fetchTxn(env: Env, cfg: GoogleConfig, purchaseToken: string) {
  let data: any
  try {
    data = await fetchGoogleSubscription(env, purchaseToken)
  } catch {
    return { ok: false as const, reason: 'lookup_failed' }
  }
  const resolved = googleTxnFromApiPurchase(data, cfg, purchaseToken)
  if (!resolved.ok) return { ok: false as const, reason: 'purchase_not_active' }
  return { ok: true as const, txn: resolved.txn, data }
}

export async function applyGoogleEvent(
  env: Env, notificationType: number, purchaseToken: string, cfg: GoogleConfig,
): Promise<GoogleNotificationResult> {
  if (!purchaseToken) return { handled: false, reason: 'missing_purchase_token' }
  switch (notificationType) {
    case RTDN.PURCHASED:
    case RTDN.RENEWED:
    case RTDN.RECOVERED:
    case RTDN.RESTARTED: {
      const fetched = await fetchTxn(env, cfg, purchaseToken)
      if (!fetched.ok) return { handled: false, reason: fetched.reason }
      const userId = await resolveOwnerUserId(env, purchaseToken)
      if (!userId) return { handled: false, reason: 'unknown_user' }
      const txn = fetched.txn
      const res = await applyPaidPeriod(env, {
        userId,
        source: 'google',
        externalSubscriptionId: txn.purchaseToken,
        externalPaymentId: txn.orderId,
        plan: txn.plan,
        amountCents: txn.amountCents,
        periodStart: txn.periodStart,
        periodEnd: txn.periodEnd,
        environment: txn.environment,
      })
      return {
        handled: true,
        actions: [
          res.duplicate ? 'duplicate_payment' : 'paid_period',
          res.commission.created ? 'commission_created' : `commission_skipped:${res.commission.reason || 'unknown'}`,
        ],
      }
    }
    case RTDN.CANCELED: {
      // Auto-renew off: flag only, for this subscription's current
      // period — access runs to the period end, like Apple's
      // DID_CHANGE_RENEWAL_STATUS.
      const fetched = await fetchTxn(env, cfg, purchaseToken)
      const periodEnd = fetched.ok ? fetched.txn.periodEnd : null
      await setMembershipCancelFlagByExternalId(env.DB, 'google', purchaseToken, 1, periodEnd)
      return { handled: true, actions: ['renewal_status'] }
    }
    case RTDN.ON_HOLD: {
      const fetched = await fetchTxn(env, cfg, purchaseToken)
      const applied = await applyRailStatus(env, {
        source: 'google', externalSubscriptionId: purchaseToken,
        status: 'past_due', periodEnd: fetched.ok ? fetched.txn.periodEnd : null,
      })
      if (!applied) return { handled: true, actions: ['stale_period'] }
      // Tell the owner — once per failed period, deduped like the
      // Apple DID_FAIL_TO_RENEW path. Best-effort.
      try {
        const sub = await getSubscriptionByExternalId(env.DB, 'google', purchaseToken).catch(() => null)
        if (sub?.user_id) {
          const failKey = `google:${purchaseToken}:${fetched.ok ? String(fetched.txn.periodEnd || '') : ''}`
          const already = await notificationExistsWithPayloadValue(
            env.DB, sub.user_id, 'payment_failed', 'invoice_id', failKey,
          )
          if (!already) {
            await createNotification(env, sub.user_id, 'payment_failed', {
              invoice_id: failKey, source: 'google',
            })
          }
        }
      } catch { /* best-effort */ }
      return { handled: true, actions: ['past_due'] }
    }
    case RTDN.IN_GRACE_PERIOD: {
      const fetched = await fetchTxn(env, cfg, purchaseToken)
      const applied = await applyRailStatus(env, {
        source: 'google', externalSubscriptionId: purchaseToken,
        status: 'active', periodEnd: fetched.ok ? fetched.txn.periodEnd : null,
      })
      return { handled: true, actions: [applied ? 'grace_period' : 'stale_period'] }
    }
    case RTDN.EXPIRED: {
      const fetched = await fetchTxn(env, cfg, purchaseToken)
      const applied = await applyRailStatus(env, {
        source: 'google', externalSubscriptionId: purchaseToken,
        status: 'canceled', periodEnd: fetched.ok ? fetched.txn.periodEnd : null,
      })
      return { handled: true, actions: [applied ? 'expired' : 'stale_period'] }
    }
    case RTDN.REVOKED: {
      const fetched = await fetchTxn(env, cfg, purchaseToken)
      if (fetched.ok) {
        await applyRailRefund(env, {
          source: 'google', externalPaymentId: fetched.txn.orderId,
          externalSubscriptionId: purchaseToken, periodEnd: fetched.txn.periodEnd,
        })
      }
      const applied = await applyRailStatus(env, {
        source: 'google', externalSubscriptionId: purchaseToken,
        status: 'canceled', periodEnd: fetched.ok ? fetched.txn.periodEnd : null,
      })
      return { handled: true, actions: [applied ? 'revoked' : 'stale_period'] }
    }
    default:
      // Price changes, deferrals, pauses and the rest: acknowledged
      // without action.
      return { handled: true, actions: ['ignored'] }
  }
}

export async function handleGoogleNotification(
  env: Env, body: any,
): Promise<GoogleNotificationResult> {
  const cfg = googleConfig(env)
  if (!cfg.serviceAccountJson) return { handled: false, reason: 'not_configured' }
  const dataB64 = body?.message?.data
  if (typeof dataB64 !== 'string' || !dataB64) return { handled: false, reason: 'missing_payload' }
  let notice: any
  try {
    notice = JSON.parse(new TextDecoder().decode(
      Uint8Array.from(atob(dataB64.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0)),
    ))
  } catch {
    return { handled: false, reason: 'invalid_payload' }
  }
  if (notice?.packageName && notice.packageName !== cfg.packageName) {
    return { handled: false, reason: 'package_mismatch' }
  }
  if (notice?.testNotification) return { handled: true, actions: ['ignored_test'] }

  const voided = notice?.voidedPurchaseNotification
  if (voided?.purchaseToken && voided?.orderId) {
    // A refund/void: reverse through the one refund path. The tombstone
    // lands first inside applyRailRefund, so a paid period arriving
    // later can never activate on refunded money.
    const reversed = await applyRailRefund(env, {
      source: 'google',
      externalPaymentId: String(voided.orderId),
      externalSubscriptionId: String(voided.purchaseToken),
    })
    return { handled: true, actions: [reversed ? 'commission_reversed' : 'no_commission_to_reverse'] }
  }

  const subNotice = notice?.subscriptionNotification
  if (subNotice) {
    return applyGoogleEvent(
      env, Number(subNotice.notificationType || 0), String(subNotice.purchaseToken || ''), cfg,
    )
  }
  // One-time product notices and anything else: acknowledged.
  return { handled: true, actions: ['ignored'] }
}
