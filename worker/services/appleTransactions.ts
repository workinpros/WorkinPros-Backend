// Client-submitted Apple transactions (signup completion + restore).
//
// Production path: the app sends the StoreKit 2 signed transaction (JWS);
// it is verified against Apple's root exactly like a server notification
// before anything is trusted. Dev path: outside live/production the app may
// send the decoded fields instead (StoreKit Testing in Xcode signs with a
// local test chain, not Apple's root) — same fields, landed the same way.

import type { Env } from '../types'
import { verifyJwsEs256Chain } from './jws'
import { appleConfig, applePriceToCents, msToIso, planForProduct, type AppleConfig } from './appleNotifications'
import { isLive, isProductionEnv } from './stripe'
import { listExternalSubscriptionOwnerIds } from '../db/queries'

export type AppleTxn = {
  productId: string
  plan: string
  transactionId: string
  originalTransactionId: string
  amountCents: number
  periodStart: string | null
  periodEnd: string | null
  appAccountToken: string | null
  environment: string
}

export type ResolvedApple =
  | { ok: true; txn: AppleTxn }
  | { ok: false; error: string; status: 400 | 503 }

function txnFromPayload(payload: any, cfg: AppleConfig, environment: string): ResolvedApple {
  if (payload?.bundleId && payload.bundleId !== cfg.bundleId) {
    return { ok: false, error: 'That purchase belongs to a different app.', status: 400 }
  }
  if (payload?.revocationDate) return { ok: false, error: 'That purchase was refunded.', status: 400 }
  const plan = planForProduct(payload?.productId, cfg)
  if (!plan) return { ok: false, error: 'Unknown subscription product.', status: 400 }
  const transactionId = String(payload?.transactionId || '')
  const originalTransactionId = String(payload?.originalTransactionId || '')
  if (!transactionId || !originalTransactionId) {
    return { ok: false, error: 'The purchase is missing its transaction ids.', status: 400 }
  }
  // p368: the paid period must still be live. Apple can hand back an old
  // subscription (a later renewal transaction, already expired) at the
  // purchase sheet or on Restore, and a verified signature alone used to
  // open an account on it. Revocation is refused above. No grace or
  // billing-retry extension is read here: the signed transaction carries
  // none on this path, and a failed renewal already lands past_due from
  // Apple's server notification, which locks the account — inventing
  // extra time here would contradict that. A missing end is refused too:
  // the membership gate treats a missing end as still valid.
  const periodEnd = msToIso(payload?.expiresDate)
  if (!periodEnd) {
    return { ok: false, error: 'Apple could not confirm that subscription is active. Please try again.', status: 400 }
  }
  if (periodEnd <= new Date().toISOString()) {
    return { ok: false, error: 'That Apple subscription has ended. Subscribe again to continue.', status: 400 }
  }
  return {
    ok: true,
    txn: {
      productId: String(payload.productId),
      plan,
      transactionId,
      originalTransactionId,
      amountCents: applePriceToCents(payload?.price),
      periodStart: msToIso(payload?.purchaseDate),
      periodEnd,
      appAccountToken: payload?.appAccountToken ? String(payload.appAccountToken) : null,
      environment,
    },
  }
}

export async function resolveAppleTransaction(env: Env, body: any): Promise<ResolvedApple> {
  const cfg = appleConfig(env)
  const jws = typeof body?.apple_transaction_jws === 'string' ? body.apple_transaction_jws : ''
  if (jws) {
    let jwsError: ResolvedApple | null = null
    if (!cfg.roots.length) {
      jwsError = { ok: false, error: 'Apple payments are not configured yet.', status: 503 }
    } else {
      try {
        const payload: any = (await verifyJwsEs256Chain(jws, cfg.roots)).payload
        const environment = String(payload?.environment || '')
        // Dec 16 launch gate: production refuses Sandbox unless
        // APPLE_ALLOW_SANDBOX_IN_PRODUCTION is explicitly 'true'.
        // TestFlight purchases ARE Sandbox, so without that flag a
        // TestFlight build pointed at production cannot buy/restore;
        // the practice/staging Workers (Sandbox-configured) are
        // unaffected, and existing real subscriptions are untouched.
        if (environment === 'Sandbox' && isProductionEnv(env)
          && env.APPLE_ALLOW_SANDBOX_IN_PRODUCTION !== 'true') {
          jwsError = { ok: false, error: 'That purchase is from a different store environment.', status: 400 }
        } else if (cfg.environment && environment && environment !== cfg.environment && environment !== 'Sandbox') {
          jwsError = { ok: false, error: 'That purchase is from a different store environment.', status: 400 }
        } else {
          return txnFromPayload(payload, cfg, environment || 'Production')
        }
      } catch {
        jwsError = { ok: false, error: 'Apple could not verify that purchase.', status: 400 }
      }
    }
    // Outside live/production, a decoded-fields purchase (StoreKit Testing in
    // Xcode signs with a local chain Apple's root cannot verify) may still
    // land through the dev bridge below. In live/production the JWS verdict
    // is final.
    const hasDevObject = body?.apple_transaction && typeof body.apple_transaction === 'object'
    if (!hasDevObject || isLive(env) || isProductionEnv(env)) return jwsError
  }
  const obj = body?.apple_transaction
  if (obj && typeof obj === 'object') {
    if (isLive(env) || isProductionEnv(env)) {
      return { ok: false, error: 'In-app payment is not available yet.', status: 503 }
    }
    // Dev bridge (local + test builds): decoded StoreKit Testing fields.
    return txnFromPayload({
      bundleId: cfg.bundleId,
      productId: obj.productId,
      transactionId: obj.transactionId,
      originalTransactionId: obj.originalTransactionId || obj.transactionId,
      price: typeof obj.priceMilliunits === 'number' ? obj.priceMilliunits : undefined,
      purchaseDate: obj.purchaseDateMs,
      expiresDate: obj.expiresDateMs,
      appAccountToken: obj.appAccountToken,
    }, cfg, 'Dev')
  }
  return { ok: false, error: 'No Apple purchase was provided.', status: 400 }
}

export const APPLE_OTHER_ACCOUNT_ERROR =
  'That Apple subscription is already tied to another WorkinPros account. Sign in to that account, or contact support.'

/**
 * p368: one Apple original subscription belongs to one WorkinPros account
 * row, forever. The tie is read from BOTH places it can live — the
 * membership row (an account whose Apple landing predates the ledger
 * write has only this) and the payment-period ledger (the membership row
 * stops naming Apple when the owner later pays on another rail).
 *
 * "Same account" is the same users row id. Portals are separate rows per
 * role sharing one email, and an Apple plan only ever matches one role,
 * so a sibling portal is never a paid subscription's owner. A claimant
 * who already owns the subscription passes (same-account Restore and
 * renewals, including an owner left sharing the id by the pre-p368 bug);
 * a signup, which has no account yet, passes only when nobody owns it.
 * A deleted or deactivated account still holds its tie — freeing one is
 * a support decision, not something a presented transaction can do.
 */
export async function appleSubscriptionBelongsToAnother(
  db: D1Database, originalTransactionId: string, userId: string | null,
): Promise<boolean> {
  const owners = await listExternalSubscriptionOwnerIds(db, 'apple', originalTransactionId)
  return owners.length > 0 && !(userId && owners.includes(userId))
}
