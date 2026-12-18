// New Pro signup payment gate.
// The flag is set only when a Pro account is created. Payment is real only when
// the existing subscription row is active or trialing under the same rules as
// requireActiveSubscription. A browser return URL is never an input.

import type { Env } from '../types'
import { isLive, isProductionEnv } from './stripe'
import {
  clearProSignupPaymentForStripeSubscription,
  clearProSignupPaymentRequired,
  getSubscription,
  setProSignupPaymentRequired,
} from '../db/queries'

export const PRO_SIGNUP_PAYMENT_MESSAGE =
  'Complete your Pro subscription to finish setting up your WorkinPros account.'

type SubSnap = {
  status?: string | null
  stripe_subscription_id?: string | null
  external_id?: string | null
  source?: string | null
  current_period_end?: string | null
} | null | undefined

type AccountSnap = {
  id?: string
  role?: string | null
  pro_signup_payment_required?: number | boolean | null
} | null | undefined

function isComplimentarySubscriptionId(id?: string | null): boolean {
  return !!id && id.startsWith('sub_stub_comp_')
}

function isDevStubSubscriptionId(id?: string | null): boolean {
  return !!id && id.startsWith('sub_stub') && !id.startsWith('sub_stub_comp_')
}

function periodStillValid(end?: string | null): boolean {
  if (!end) return true
  const t = Date.parse(end)
  return Number.isNaN(t) || t > Date.now()
}

/** Same paid-access rule the marketplace gate already uses. */
export function subscriptionEntitlesPro(env: Env, sub: SubSnap): boolean {
  if (!sub) return false
  if (sub.status !== 'active' && sub.status !== 'trialing') return false
  if (!isProductionEnv(env)) return true
  const sid = sub.source && sub.source !== 'stripe'
    ? (sub.external_id || sub.stripe_subscription_id || null)
    : (sub.stripe_subscription_id || sub.external_id || null)
  const allowed = !!sid && (
    (!sid.startsWith('sub_stub') && !sid.startsWith('sub_demo'))
    || isComplimentarySubscriptionId(sid)
  )
  if (!allowed || isDevStubSubscriptionId(sid) || !periodStillValid(sub.current_period_end)) return false
  return true
}

/** True only for a new Pro whose signup payment flag is still set and who is not entitled. */
export function newProSignupPaymentBlocked(env: Env, user: AccountSnap, sub: SubSnap): boolean {
  if (!user || user.role !== 'pro' || !user.pro_signup_payment_required) return false
  return !subscriptionEntitlesPro(env, sub)
}

/**
 * Local/dev auto-subscription. Realtors keep the previous stub.
 * New pros do not, so they stay on the payment step until stub-activate or live Stripe.
 */
export function shouldMintDevSubscription(role: string, env: Env): boolean {
  return role === 'realtor' && !isLive(env) && !isProductionEnv(env)
}

export function unpaidNewProBillingPath(user: AccountSnap): '/billing' | null {
  if (!user || user.role !== 'pro' || !user.pro_signup_payment_required) return null
  return '/billing'
}

export async function markNewProSignupPaymentRequired(
  db: D1Database,
  user: { id: string; role: string; pro_signup_payment_required?: number | boolean | null },
): Promise<void> {
  if (user.role !== 'pro') return
  await setProSignupPaymentRequired(db, user.id)
  user.pro_signup_payment_required = 1
}

/** Clears the signup flag once the stored subscription actually entitles the Pro. */
export async function releaseProSignupPaymentIfEntitled(env: Env, userId: string): Promise<boolean> {
  const sub = await getSubscription(env.DB, userId)
  if (!subscriptionEntitlesPro(env, sub)) return false
  await clearProSignupPaymentRequired(env.DB, userId)
  return true
}

export async function releaseProSignupPaymentForStripeStatus(
  db: D1Database,
  stripeSubId: string,
  status: string,
): Promise<void> {
  if (status !== 'active' && status !== 'trialing') return
  if (!stripeSubId) return
  await clearProSignupPaymentForStripeSubscription(db, stripeSubId)
}
