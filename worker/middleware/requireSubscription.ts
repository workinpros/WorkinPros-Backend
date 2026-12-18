// Subscription gate for paid roles. Pros and realtors need an active (or trialing)
// subscription to use the marketplace — mirrors the realtor verification gate. Covers the
// lapsed-card case: Stripe marks the subscription past_due/unpaid/canceled, the account locks,
// and the user fixes their payment method from the (always-accessible) Billing page.
//
// Rules:
//   - Only applies to role pro/realtor — property owners and admins always pass.
//   - Existing accounts are enforced when Stripe is live (no keys -> stub mode, never locks).
//   - New Pros (pro_signup_payment_required) stay locked until that subscription is paid,
//     including stub mode. Billing stays reachable so they can finish payment.
//   - In production, stub subscription ids (sub_stub_*) never count as paid access.
//   - Responds 402 Payment Required with a message the frontend surfaces.
//
// requireProSignupPayment is the new-Pro half of this gate. Bookings, availability,
// and message reads stay open for lapsed flag=0 pros and for other roles. A new
// unpaid Pro is still rejected there, using this same check.

import type { MiddlewareHandler } from 'hono'
import type { Env, Vars } from '../types'
import { isLive, isProductionEnv, stripeProductionBlockReason } from '../services/stripe'
import { getSubscription, getUserById } from '../db/queries'
import {
  PRO_SIGNUP_PAYMENT_MESSAGE,
  newProSignupPaymentBlocked,
  releaseProSignupPaymentIfEntitled,
} from '../services/proSignupPayment'

const MSG = 'Your subscription is inactive. Open Billing & subscription to reactivate and regain access.'

/** Auto-minted local/dev stubs (blocked in production). */
function isDevStubSubscriptionId(id?: string | null): boolean {
  return !!id && id.startsWith('sub_stub') && !id.startsWith('sub_stub_comp_')
}

/** Manual complimentary grants (e.g. sub_stub_comp_year) — allowed when status is active. */
function isComplimentarySubscriptionId(id?: string | null): boolean {
  return !!id && id.startsWith('sub_stub_comp_')
}

function periodStillValid(end?: string | null): boolean {
  if (!end) return true
  const t = Date.parse(end)
  return Number.isNaN(t) || t > Date.now()
}

/**
 * New-Pro signup payment only. No-ops unless role is pro and
 * pro_signup_payment_required is set. Does not apply the live-Stripe lock, so
 * existing Pros (flag 0), including lapsed ones, keep their previous access.
 */
export const requireProSignupPayment: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> =
  async (c, next) => {
    if (c.get('role') !== 'pro') return next()
    const account = await getUserById(c.env.DB, c.get('userId'))
    if (!account?.pro_signup_payment_required) return next()
    const signupSub = await getSubscription(c.env.DB, c.get('userId'))
    if (newProSignupPaymentBlocked(c.env, account, signupSub)) {
      return c.json({
        error: PRO_SIGNUP_PAYMENT_MESSAGE,
        subscription_required: true,
        signup_payment_required: true,
      }, 402)
    }
    await releaseProSignupPaymentIfEntitled(c.env, account.id)
    await next()
  }

export const requireActiveSubscription: MiddlewareHandler<{ Bindings: Env; Variables: Vars }> =
  async (c, next) => {
    const role = c.get('role')
    if (role !== 'pro' && role !== 'realtor') return next()
    if (isProductionEnv(c.env) && !isLive(c.env)) {
      const reason = stripeProductionBlockReason(c.env)
        || 'Billing is not configured for production. Contact support.'
      return c.json({ error: reason, subscription_required: true, billing_misconfigured: true }, 503)
    }
    // Same signup check used on bookings and message reads. Existing Pros have
    // the flag unset and continue into the live-Stripe checks below.
    const signupGate = await requireProSignupPayment(c, async () => {})
    if (signupGate) return signupGate
    if (!isLive(c.env)) return next() // local/staging stub: never lock existing accounts
    const sub = await getSubscription(c.env.DB, c.get('userId'))
    if (!sub || (sub.status !== 'active' && sub.status !== 'trialing')) {
      return c.json({ error: MSG, subscription_required: true }, 402)
    }
    // Judge by the rail that paid last: Apple/Google rows carry their real id
    // in external_id; a leftover stub Stripe id must not lock them out.
    const sid = sub.source && sub.source !== 'stripe'
      ? ((sub as any).external_id || sub.stripe_subscription_id || null)
      : (sub.stripe_subscription_id || (sub as any).external_id || null)
    // Real Stripe ids, or explicit complimentary grants. Block generic sub_stub_* only.
    const allowedId = !!sid && (
      (!sid.startsWith('sub_stub') && !sid.startsWith('sub_demo'))
      || isComplimentarySubscriptionId(sid)
    )
    if (isProductionEnv(c.env) && (!allowedId || isDevStubSubscriptionId(sid) || !periodStillValid(sub.current_period_end))) {
      return c.json({ error: MSG, subscription_required: true }, 402)
    }
    await next()
  }

/** Boolean form of requireActiveSubscription for object-level checks
 *  (file reads) where a middleware response does not fit. Same rules. */
export async function hasPaidAccess(env: Env, userId: string, role: string): Promise<boolean> {
  if (role !== 'pro' && role !== 'realtor') return true
  if (isProductionEnv(env) && !isLive(env)) return false
  if (role === 'pro') {
    const account = await getUserById(env.DB, userId)
    if (account?.pro_signup_payment_required) {
      const signupSub = await getSubscription(env.DB, userId)
      if (newProSignupPaymentBlocked(env, account, signupSub)) return false
    }
  }
  if (!isLive(env)) return true
  const sub = await getSubscription(env.DB, userId)
  if (!sub || (sub.status !== 'active' && sub.status !== 'trialing')) return false
  const sid = sub.source && sub.source !== 'stripe'
    ? ((sub as any).external_id || sub.stripe_subscription_id || null)
    : (sub.stripe_subscription_id || (sub as any).external_id || null)
  const allowedId = !!sid && (
    (!sid.startsWith('sub_stub') && !sid.startsWith('sub_demo'))
    || isComplimentarySubscriptionId(sid)
  )
  if (isProductionEnv(env) && (!allowedId || isDevStubSubscriptionId(sid) || !periodStillValid(sub.current_period_end))) return false
  return true
}
