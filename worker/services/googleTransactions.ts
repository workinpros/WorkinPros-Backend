// Client-submitted Google Play purchases (signup completion + restore).
//
// Production path: the app sends the Play Billing purchase token; the
// backend asks Google's Play Developer API (purchases.subscriptionsv2.get)
// what that token really is — product, period, state — signed in with the
// Play service account, before anything is trusted. Dev path: outside
// live/production the app may send the decoded purchase fields instead
// (a local/emulator build cannot complete a real Play purchase) — same
// fields, landed the same way. Mirrors appleTransactions.ts throughout.
//
// Google vocabulary mapped onto the Apple shape:
//   purchase token  -> the subscription tie (Apple's originalTransactionId):
//                      one token names one subscription chain, so it is the
//                      externalSubscriptionId and the one-account tie key.
//   latest order id -> the per-period payment id (Apple's transactionId).
//   test purchase   -> environment 'Sandbox': license-test purchases are
//                      test money — they activate for testing but never
//                      earn a commission or a customer-history row, exactly
//                      like an Apple Sandbox period in applyPaidPeriod.

import type { Env } from '../types'
import { PLANS, isLive, isProductionEnv, type PlanKey } from './stripe'
import { listExternalSubscriptionOwnerIds } from '../db/queries'

export type GoogleConfig = {
  packageName: string
  serviceAccountJson: string | null
  proProductId: string | null
  proAnnualProductId: string | null
  realtorProductId: string | null
}

export function googleConfig(env: Env): GoogleConfig {
  return {
    packageName: env.GOOGLE_PLAY_PACKAGE_NAME || 'com.workinpros.app',
    serviceAccountJson: env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || null,
    proProductId: env.GOOGLE_PRO_PRODUCT_ID || null,
    proAnnualProductId: env.GOOGLE_PRO_ANNUAL_PRODUCT_ID || null,
    realtorProductId: env.GOOGLE_REALTOR_PRODUCT_ID || null,
  }
}

export function planForGoogleProduct(productId: unknown, cfg: GoogleConfig): string | null {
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

export type GoogleTxn = {
  productId: string
  plan: string
  /** The purchase token — the subscription tie (externalSubscriptionId). */
  purchaseToken: string
  /** The latest order id — the per-period payment id (externalPaymentId). */
  orderId: string
  amountCents: number
  periodStart: string | null
  periodEnd: string | null
  /** The account id the app set on the purchase. On the client path this
   *  is the raw value read back from the device purchase (the hold token
   *  at signup, the user id when signed in); Google's API only ever
   *  returns a one-way hash of it, so the raw value can only come from
   *  the device that made the purchase. It is used for ONE check — the
   *  signup hold-token comparison — never as payment truth: every money
   *  fact below comes from Google's API answer, and the purchase token
   *  itself is single-use and single-owner, so a claim cannot spend
   *  someone else's purchase. */
  obfuscatedAccountId: string | null
  environment: string
}

export type ResolvedGoogle =
  | { ok: true; txn: GoogleTxn }
  | { ok: false; error: string; status: 400 | 503 }

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function msToIso(ms: unknown): string | null {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return null
  return new Date(n).toISOString()
}

/**
 * Translate a Play Developer API subscriptionsv2 answer into the shared
 * transaction shape, refusing anything that is not a live paid period —
 * the same refusals txnFromPayload makes for Apple: unknown product,
 * missing ids, refunded/ended, no period end, period already over.
 * States: ACTIVE and IN_GRACE_PERIOD are live; CANCELED still names a
 * live period (auto-renew off, access until the end); EXPIRED / ON_HOLD /
 * PAUSED are not a live paid period on this path (a hold or pause lands
 * through the server notifications instead).
 */
export function googleTxnFromApiPurchase(
  data: any, cfg: GoogleConfig, purchaseToken: string, claimedObfuscatedId?: string | null,
): ResolvedGoogle {
  const items = Array.isArray(data?.lineItems) ? data.lineItems : []
  let item: any = null
  let plan: string | null = null
  for (const li of items) {
    const p = planForGoogleProduct(li?.productId, cfg)
    if (p) { item = li; plan = p; break }
  }
  if (!item || !plan) return { ok: false, error: 'Unknown subscription product.', status: 400 }
  const orderId = String(data?.latestOrderId || '')
  if (!orderId) return { ok: false, error: 'The purchase is missing its order id.', status: 400 }
  const state = String(data?.subscriptionState || '')
  if (state === 'SUBSCRIPTION_STATE_EXPIRED') {
    return { ok: false, error: 'That Google Play subscription has ended. Subscribe again to continue.', status: 400 }
  }
  if (state === 'SUBSCRIPTION_STATE_ON_HOLD' || state === 'SUBSCRIPTION_STATE_PAUSED') {
    return { ok: false, error: 'That Google Play subscription is not active right now.', status: 400 }
  }
  // The paid period must still be live — the p368 rule from the Apple
  // path: a verified answer alone does not open an account on a period
  // that already ended, and a missing end is refused too (the membership
  // gate treats a missing end as still valid).
  const periodEnd = isoOrNull(item?.expiryTime)
  if (!periodEnd) {
    return { ok: false, error: 'Google could not confirm that subscription is active. Please try again.', status: 400 }
  }
  if (periodEnd <= new Date().toISOString()) {
    return { ok: false, error: 'That Google Play subscription has ended. Subscribe again to continue.', status: 400 }
  }
  const isTest = !!data?.testPurchase
  return {
    ok: true,
    txn: {
      productId: String(item.productId),
      plan,
      purchaseToken,
      orderId,
      // subscriptionsv2 does not carry the charged amount; the plan's
      // price is the price (Play sells the base plan at its set price).
      amountCents: PLANS[plan as PlanKey]?.price_cents ?? 0,
      periodStart: isoOrNull(data?.startTime),
      periodEnd,
      obfuscatedAccountId: claimedObfuscatedId ? String(claimedObfuscatedId) : null,
      environment: isTest ? 'Sandbox' : 'Production',
    },
  }
}

// --- Play Developer API access (service-account OAuth, RS256 JWT) ---

function base64UrlEncode(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----BEGIN [^-]+-----/, '').replace(/-----END [^-]+-----/, '').replace(/\s+/g, '')
  const bin = atob(b64)
  const buf = new ArrayBuffer(bin.length)
  const view = new Uint8Array(buf)
  for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i)
  return buf
}

let cachedToken: { email: string; token: string; expiresAt: number } | null = null

async function googleAccessToken(cfg: GoogleConfig): Promise<string> {
  const sa = JSON.parse(String(cfg.serviceAccountJson)) as { client_email?: string; private_key?: string }
  if (!sa.client_email || !sa.private_key) throw new Error('service account json incomplete')
  const now = Math.floor(Date.now() / 1000)
  if (cachedToken && cachedToken.email === sa.client_email && cachedToken.expiresAt > now + 60) {
    return cachedToken.token
  }
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
  const claim = base64UrlEncode(new TextEncoder().encode(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })))
  const signingInput = `${header}.${claim}`
  const key = await crypto.subtle.importKey(
    'pkcs8', pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  )
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput))
  const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }).toString(),
  })
  if (!res.ok) throw new Error(`google token exchange failed (${res.status})`)
  const data = await res.json().catch(() => null) as any
  if (!data?.access_token) throw new Error('google token exchange returned no token')
  cachedToken = {
    email: sa.client_email,
    token: String(data.access_token),
    expiresAt: now + (Number(data.expires_in) || 3600),
  }
  return cachedToken.token
}

/** Ask Google what a purchase token is. Throws on any transport/API
 *  failure — callers decide whether that is a refusal or a retry. */
export async function fetchGoogleSubscription(env: Env, purchaseToken: string): Promise<any> {
  const cfg = googleConfig(env)
  if (!cfg.serviceAccountJson) throw new Error('google play is not configured')
  const token = await googleAccessToken(cfg)
  const url = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/'
    + encodeURIComponent(cfg.packageName)
    + '/purchases/subscriptionsv2/tokens/'
    + encodeURIComponent(purchaseToken)
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(`google subscription lookup failed (${res.status})`)
  return res.json()
}

export async function resolveGoogleTransaction(env: Env, body: any): Promise<ResolvedGoogle> {
  const cfg = googleConfig(env)
  const purchaseToken = typeof body?.google_purchase_token === 'string' ? body.google_purchase_token : ''
  const claimed = body?.google_purchase && typeof body.google_purchase === 'object'
    ? (body.google_purchase as any) : null
  if (purchaseToken) {
    if (!cfg.serviceAccountJson) {
      // Not configured: in live/production the verdict is final; outside
      // it, a decoded dev purchase may still land through the bridge.
      if (isLive(env) || isProductionEnv(env) || !claimed) {
        return { ok: false, error: 'Google payments are not configured yet.', status: 503 }
      }
    } else {
      try {
        const data = await fetchGoogleSubscription(env, purchaseToken)
        return googleTxnFromApiPurchase(data, cfg, purchaseToken, claimed?.obfuscatedAccountId ?? null)
      } catch {
        return { ok: false, error: 'Google could not verify that purchase.', status: 400 }
      }
    }
  }
  if (claimed) {
    if (isLive(env) || isProductionEnv(env)) {
      return { ok: false, error: 'In-app payment is not available yet.', status: 503 }
    }
    // Dev bridge (local + test builds): decoded Play purchase fields,
    // shaped like the API answer so the same checks apply.
    const purchaseTimeMs = Number(claimed.purchaseTimeMs || 0)
    const expiryTimeMs = Number(claimed.expiryTimeMs || 0)
    return googleTxnFromApiPurchase({
      latestOrderId: claimed.orderId,
      startTime: purchaseTimeMs ? new Date(purchaseTimeMs).toISOString() : null,
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      testPurchase: claimed.testPurchase ? {} : undefined,
      lineItems: [{
        productId: claimed.productId,
        expiryTime: expiryTimeMs ? new Date(expiryTimeMs).toISOString() : null,
      }],
    }, cfg, String(claimed.purchaseToken || purchaseToken || ''), claimed.obfuscatedAccountId ?? null)
  }
  if (purchaseToken && !cfg.serviceAccountJson) {
    return { ok: false, error: 'Google payments are not configured yet.', status: 503 }
  }
  return { ok: false, error: 'No Google purchase was provided.', status: 400 }
}

export const GOOGLE_OTHER_ACCOUNT_ERROR =
  'That Google Play subscription is already tied to another WorkinPros account. Sign in to that account, or contact support.'

/**
 * The p368 tie, Google side: one purchase token (one subscription chain)
 * belongs to one WorkinPros account row, forever. Read from BOTH places
 * the tie can live — the membership row and the payment-period ledger —
 * exactly like appleSubscriptionBelongsToAnother.
 */
export async function googleSubscriptionBelongsToAnother(
  db: D1Database, purchaseToken: string, userId: string | null,
): Promise<boolean> {
  if (!purchaseToken) return false
  const owners = await listExternalSubscriptionOwnerIds(db, 'google', purchaseToken)
  return owners.length > 0 && !(userId && owners.includes(userId))
}
