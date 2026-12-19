// Module 10 — Payments & subscriptions (Stripe). Mounted at /api root.
// Webhooks are the source of truth in live mode; a stub-activate path stands in locally.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { rateLimit } from '../middleware/rateLimit'
import {
  PLANS, type PlanKey, isLive, createCheckout, createPortal,
  isProductionEnv, stripeProductionBlockReason, stripeMode,
  cancelSubscription, verifyWebhook, webhookEventLivemodeAllowed, ensurePriceId, ensureCustomer,
  createSubscriptionForElements, getSubscriptionState, resolvePlanForPriceId, createSetupIntent, setDefaultPaymentMethod,
  getPlanPricing, planPriceCents,
  listPaymentMethods, getSubscriptionDefaultPm, detachPaymentMethod, getPaymentMethodCustomer,
  resumeSubscription, createSubscriptionWithCard, cancelSubscriptionNow,
  lookupInvoiceIdForPaymentIntent, scheduleSubscriptionPriceChange, releaseSubscriptionSchedule,
  getSubscriptionLatestInvoice,
} from '../services/stripe'
import { processPaidInvoiceForRepresentative, reverseCommissionForInvoice } from '../services/repCommission'
import { createNotification } from '../services/notify'
import { applyDisputeClosed, applyDisputeOpened, applyPaidPeriod, recordStripePaidPeriod } from '../services/subscriptionEvents'
import { APPLE_OTHER_ACCOUNT_ERROR, appleSubscriptionBelongsToAnother, resolveAppleTransaction } from '../services/appleTransactions'
import { GOOGLE_OTHER_ACCOUNT_ERROR, googleSubscriptionBelongsToAnother, resolveGoogleTransaction } from '../services/googleTransactions'
import { getPaymentPeriodByExternalPaymentId } from '../db/queries'
import { chargeRefundReversesCommission, resolveRefundCommissionLink } from '../services/representative'
import { syncRepresentativeConnectFromAccountUpdated } from '../services/affiliateConnect'
import { syncAffiliatePayoutFromTransfer } from '../services/affiliateWithdraw'
import { releaseProSignupPaymentForStripeStatus, releaseProSignupPaymentIfEntitled } from '../services/proSignupPayment'
import { publicOrigin } from '../services/origin'
import {
  claimBillingOperation, effectiveSubscriptionStatus, releaseBillingOperation,
  storeManageMessage, storeManagedSubscription, subscriptionEntitled, webhookEventSummary,
} from '../services/billingState'
import { billingHistoryPageParams, customerBillingHistoryPage } from '../services/billingHistory'
import {
  getUserById, getSubscription, getSubscriptionByStripeId, notificationExistsWithPayloadValue,
  upsertSubscription, setSubscriptionStatusByStripeId,
  attachStripeSubscriptionByCustomer,
  recordBillingEvent, listBillingEvents,
  listBookingPaymentsForUser, getBookingIdByPaymentIntent,
  upsertBookingPayment,
  setPendingPlanChange, clearPendingPlanChange, applyPendingPlanIfDue,
} from '../db/queries'

const CONNECT_RETIRED =
  'Stripe Connect payouts are retired. Add Venmo, Zelle, Cash App, PayPal, or Apple Pay in Settings → Payment links.'

export const billingRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

// Guard everything except the Stripe webhook (which authenticates by signature).
billingRouter.use('/billing', sessionGuard)
billingRouter.use('/billing/*', sessionGuard)
billingRouter.use('/connect/*', sessionGuard)
billingRouter.use('/me/payments', sessionGuard)

// Dec 16: one in-flight Stripe creation per user. Parallel subscribe /
// create / restart requests cannot mint two Stripe subscriptions; the
// loser gets a retryable 409. Stripe idempotency keys below cover a
// retry whose first response was lost.
// p411: plan switches and cancels take the same per-user claim, so a
// parallel switch / cancel-switch / cancel can never interleave a
// Stripe schedule write with the local pending-plan write.
for (const path of ['/billing/create-subscription', '/billing/subscribe', '/billing/restart',
  '/billing/plan-change', '/billing/cancel-plan-change', '/billing/cancel']) {
  billingRouter.use(path, async (c, next) => {
    if (c.req.method !== 'POST') return next()
    const claim = await claimBillingOperation(c.env.DB, c.get('userId'), path)
    if (!claim) return c.json({ error: 'A billing change is already in progress. Wait a moment and try again.' }, 409)
    try { await next() } finally { await releaseBillingOperation(c.env.DB, c.get('userId'), claim) }
  })
}

/** Refusal for Stripe doors while Apple/Google owns the billing. */
function storeRefusal(c: any, sub: any) {
  return storeManagedSubscription(sub)
    ? c.json({ error: storeManageMessage(sub), source: sub.source }, 409)
    : null
}

function planForRole(role: string): PlanKey {
  if (role === 'realtor') return 'realtor_monthly'
  return 'pro_monthly'
}
const PRO_PLANS: PlanKey[] = ['pro_monthly', 'pro_annual']
/**
 * The plan the client asked for, validated against the caller's role.
 * Absent -> the role default (older clients). Null -> not allowed for the role.
 */
function requestedPlan(role: string, body: any): PlanKey | null {
  const raw = body?.plan ? String(body.plan) : ''
  if (!raw) return planForRole(role)
  if (!(raw in PLANS)) return null
  const plan = raw as PlanKey
  if (role === 'pro') return PRO_PLANS.includes(plan) ? plan : null
  if (role === 'realtor') return plan === 'realtor_monthly' ? plan : null
  return null
}
function baseUrl(c: any): string {
  return publicOrigin(c.env, c.req.url)
}
function isRealStripeSubId(id?: string | null): boolean {
  return !!id && !id.startsWith('sub_stub') && !id.startsWith('sub_demo')
}
/** Manual complimentary access (not a Stripe billing object). */
function isComplimentarySubId(id?: string | null): boolean {
  return !!id && id.startsWith('sub_stub_comp_')
}
function isRealStripeCustomerId(id?: string | null): boolean {
  return !!id && !id.startsWith('cus_stub')
}

// GET /api/plans — PUBLIC current plan pricing (admin overrides applied). The create-account
// page shows prices before any session exists, so this deliberately sits outside the
// /billing sessionGuard scope. Prices only; no keys.
billingRouter.get('/plans', async (c) => {
  // p453 (audit 249): homeowners are free — the future-phase Plus plan
  // is not a public offer and must not be listed for sale.
  const pricing = await getPlanPricing(c.env.DB)
  const { homeowner_plus: _plus, ...publicPlans } = pricing as any
  return c.json({ plans: publicPlans })
})

// GET /api/billing/config — publishable key + plan pricing for the embedded card form.
billingRouter.get('/billing/config', async (c) => {
  const pricing = await getPlanPricing(c.env.DB)
  const block = stripeProductionBlockReason(c.env)
  return c.json({
    live: isLive(c.env),
    mode: stripeMode(c.env),
    publishable_key: isLive(c.env) ? (c.env.STRIPE_PUBLISHABLE_KEY ?? null) : null,
    error: block,
    plans: Object.fromEntries(Object.entries(pricing).map(([k, v]) => [k, {
      price_cents: v.price_cents, interval: v.interval, label: v.label,
    }])),
  })
})

// POST /api/billing/create-subscription — create a Stripe subscription (default_incomplete)
// and return the PaymentIntent client secret so the embedded Elements form can confirm the card.
// In stub mode (no keys) it activates immediately so the flow stays testable.
// Property Owners never pay — only pros and realtors can subscribe (Plus is a future phase).
billingRouter.post('/billing/create-subscription', requireRole('pro', 'realtor'),
  rateLimit({ max: 10, windowMs: 60_000, key: 'create-sub' }), async (c) => {
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (!user) return c.json({ error: 'Not found' }, 404)
    const body = await c.req.json().catch(() => null) as any
    const plan = requestedPlan(user.role, body)
    if (!plan) return c.json({ error: 'That plan is not available for your account type.' }, 400)

    if (!isLive(c.env)) {
      const block = stripeProductionBlockReason(c.env)
      if (block || isProductionEnv(c.env)) {
        return c.json({ error: block || 'Billing is not configured for production.', live: false }, 503)
      }
      // Local/dev stub only: activate immediately so signup and billing UI stay testable.
      // Same rule as the live path below: never replace a live membership with a
      // second subscription (that is how a double subscribe would double-bill).
      const existingStub = await getSubscription(c.env.DB, user.id)
      if (subscriptionEntitled(existingStub)) {
        await releaseProSignupPaymentIfEntitled(c.env, user.id)
        return c.json({ error: 'You already have an active subscription. Use Billing to manage it.' }, 409)
      }
      const days = PLANS[plan].interval === 'year' ? 365 : 30
      const periodEnd = new Date(Date.now() + days * 86_400_000).toISOString()
      await upsertSubscription(c.env.DB, {
        user_id: user.id, plan, status: 'active',
        stripe_customer_id: 'cus_stub',
        stripe_subscription_id: 'sub_stub_' + user.id.slice(0, 8), current_period_end: periodEnd,
      })
      await recordBillingEvent(c.env.DB, { user_id: user.id, type: 'stub.activated', amount_cents: await planPriceCents(c.env.DB, plan) })
      await releaseProSignupPaymentIfEntitled(c.env, user.id)
      return c.json({ live: false, activated: true })
    }

    const existing = await getSubscription(c.env.DB, user.id)
    const storeBlock = storeRefusal(c, existing)
    if (storeBlock) return storeBlock
    // Never mint a second Stripe subscription for someone who already has a live one —
    // that double-bills and overwrites the D1 pointer to the original sub.
    // An active row past its period end is lapsed, not live (Dec 16).
    if (subscriptionEntitled(existing)) {
      await releaseProSignupPaymentIfEntitled(c.env, user.id)
      return c.json({ error: 'You already have an active subscription. Use Billing to manage it.' }, 409)
    }

    // Resume an incomplete / past_due Stripe sub instead of creating another one.
    if (existing && (!existing.source || existing.source === 'stripe') && isRealStripeSubId(existing.stripe_subscription_id)) {
      try {
        const state = await getSubscriptionState(c.env, existing.stripe_subscription_id)
        if (state.status === 'active' || state.status === 'trialing') {
          await upsertSubscription(c.env.DB, {
            user_id: user.id, plan, status: state.status,
            stripe_customer_id: state.customerId ?? existing.stripe_customer_id,
            stripe_subscription_id: existing.stripe_subscription_id,
            current_period_end: state.currentPeriodEnd,
            cancel_at_period_end: state.cancelAtPeriodEnd ? 1 : 0,
          })
          await releaseProSignupPaymentIfEntitled(c.env, user.id)
          return c.json({ error: 'You already have an active subscription. Use Billing to manage it.' }, 409)
        }
        if (state.clientSecret && (state.status === 'incomplete' || state.status === 'past_due' || state.status === 'unpaid')) {
          // Resume only when the saved subscription is for the plan just picked.
          // A different plan falls through to the stale-cancel below, and a fresh
          // subscription is minted for the chosen plan instead.
          if (existing.plan === plan) {
            await upsertSubscription(c.env.DB, {
              user_id: user.id, plan, status: state.status,
              stripe_customer_id: state.customerId ?? existing.stripe_customer_id,
              stripe_subscription_id: existing.stripe_subscription_id,
              current_period_end: state.currentPeriodEnd,
            })
            return c.json({
              live: true,
              subscription_id: existing.stripe_subscription_id,
              client_secret: state.clientSecret,
              publishable_key: c.env.STRIPE_PUBLISHABLE_KEY,
            })
          }
        }
        // Anything left is not live and not resumable for this plan, so
        // close it before minting a new one. p362: a cancel failure is
        // NOT swallowed — creating another subscription while the old
        // one may still charge is exactly the double-bill this guard
        // exists to prevent. cancelSubscriptionNow already tolerates an
        // already-canceled or missing subscription.
        await cancelSubscriptionNow(c.env, existing.stripe_subscription_id)
      } catch (e) {
        // A subscription Stripe no longer knows cannot charge anyone, so
        // a stale id may be replaced. Every other uncertainty (a failed
        // state read, a failed cancel) fails closed with a retryable
        // error instead of minting a second subscription blind.
        const msg = e instanceof Error ? e.message : ''
        if (!/No such subscription/i.test(msg)) {
          console.error('[billing] create-sub resume check', e)
          return c.json({ error: 'We could not check your current subscription with Stripe. Nothing was charged — try again in a moment.' }, 502)
        }
      }
    }

    try {
      const customerId = await ensureCustomer(c.env, {
        email: user.email, name: user.full_name, customerId: existing?.stripe_customer_id,
      })
      const priceId = await ensurePriceId(c.env, c.env.DB, plan)
      const { subscriptionId, clientSecret, status, payment_kind } = await createSubscriptionForElements(
        c.env, { customerId, priceId,
          idempotencyKey: `wp-elements-${user.id}-${plan}-${priceId}-${existing?.stripe_subscription_id || 'none'}` },
      )
      if (!clientSecret) {
        return c.json({ error: 'Stripe did not return a payment secret. Check price IDs and Stripe keys in Admin → API Keys.' }, 502)
      }
      await upsertSubscription(c.env.DB, {
        user_id: user.id, plan, status, stripe_customer_id: customerId, stripe_subscription_id: subscriptionId,
        source: 'stripe',
      })
      await releaseProSignupPaymentIfEntitled(c.env, user.id)
      return c.json({
        live: true,
        subscription_id: subscriptionId,
        client_secret: clientSecret,
        publishable_key: c.env.STRIPE_PUBLISHABLE_KEY,
        payment_kind,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Stripe billing failed'
      console.error('[billing] create-subscription', msg)
      return c.json({ error: msg }, 502)
    }
  })

// POST /api/billing/setup-intent — start the embedded card form to save/replace a payment method.
billingRouter.post('/billing/setup-intent', async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  if (user.role !== 'pro' && user.role !== 'realtor') {
    return c.json({ error: 'Only Pros and Realtors store a subscription card.' }, 403)
  }
  if (!isLive(c.env)) return c.json({ live: false })
  const sub = await getSubscription(c.env.DB, user.id)
  const storeBlock = storeRefusal(c, sub)
  if (storeBlock) return storeBlock
  const customerId = await ensureCustomer(c.env, {
    email: user.email, name: user.full_name, customerId: sub?.stripe_customer_id,
  })
  // Persist a real customer so Restart / Portal work after Add card.
  await upsertSubscription(c.env.DB, {
    user_id: user.id,
    plan: sub?.plan || planForRole(user.role),
    status: sub?.status || 'incomplete',
    stripe_customer_id: customerId,
    current_period_end: sub?.current_period_end ?? null,
  })
  const si = await createSetupIntent(c.env, customerId)
  return c.json({ live: true, client_secret: si.clientSecret, publishable_key: c.env.STRIPE_PUBLISHABLE_KEY })
})

// GET /api/billing/payment-methods — the caller's cards on file (brand, last4, expiry, default).
billingRouter.get('/billing/payment-methods', async (c) => {
  const sub = await getSubscription(c.env.DB, c.get('userId'))
  // A leftover Stripe card is not an Apple/Google member's payment method.
  if (storeManagedSubscription(sub)) return c.json({ live: isLive(c.env), cards: [], source: sub.source })
  if (!isLive(c.env)) return c.json({ live: false, cards: [] })
  if (!sub?.stripe_customer_id || sub.stripe_customer_id === 'cus_stub') return c.json({ live: true, cards: [] })
  try {
    const subDefault = sub.stripe_subscription_id && !sub.stripe_subscription_id.startsWith('sub_stub')
      ? await getSubscriptionDefaultPm(c.env, sub.stripe_subscription_id) : null
    const cards = await listPaymentMethods(c.env, sub.stripe_customer_id, subDefault)
    return c.json({ live: true, cards })
  } catch (err: any) {
    console.error('[billing] payment-methods failed', err?.message)
    // Keep HTTP 200 so older clients still read `cards`, but surface `error` so the
    // billing page can show a retry state instead of an empty wallet.
    return c.json({ live: true, cards: [], error: 'Could not load cards on file.' })
  }
})

// POST /api/billing/remove-card { payment_method } — detach a saved card. The card must belong
// to the caller's Stripe customer, and the default card can't be removed (make another card
// the default first) so an active subscription always has something to charge.
billingRouter.post('/billing/remove-card', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const pm = String(b.payment_method ?? '')
  if (!pm) return c.json({ error: 'payment_method required' }, 400)
  const sub = await getSubscription(c.env.DB, c.get('userId'))
  const storeBlock = storeRefusal(c, sub)
  if (storeBlock) return storeBlock
  if (!isLive(c.env) || !sub?.stripe_customer_id) return c.json({ error: 'No billing account' }, 404)
  const owner = await getPaymentMethodCustomer(c.env, pm)
  if (owner !== sub.stripe_customer_id) return c.json({ error: 'Card not found' }, 404)
  const subDefault = sub.stripe_subscription_id && !sub.stripe_subscription_id.startsWith('sub_stub')
    ? await getSubscriptionDefaultPm(c.env, sub.stripe_subscription_id) : null
  const cards = await listPaymentMethods(c.env, sub.stripe_customer_id, subDefault)
  const target = cards.find((card) => card.id === pm)
  if (target?.default) {
    return c.json({ error: 'This card is your active payment method. Add or choose another card as default first.' }, 409)
  }
  await detachPaymentMethod(c.env, pm)
  return c.json({ ok: true })
})

// POST /api/billing/default-card — set the newly-saved card as the default for auto-billing.
billingRouter.post('/billing/default-card', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const pm = String(b.payment_method ?? '')
  if (!pm) return c.json({ error: 'payment_method required' }, 400)
  const sub = await getSubscription(c.env.DB, c.get('userId'))
  const storeBlock = storeRefusal(c, sub)
  if (storeBlock) return storeBlock
  if (!sub?.stripe_customer_id) return c.json({ error: 'No billing account' }, 404)
  if (isLive(c.env)) await setDefaultPaymentMethod(c.env, sub.stripe_customer_id, pm, sub.stripe_subscription_id || undefined)
  return c.json({ ok: true })
})

// POST /api/billing/confirm — sync a subscription's status after the client confirms the card.
billingRouter.post('/billing/confirm', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const subId = String(b.subscription_id ?? '')
  const sub = await getSubscription(c.env.DB, c.get('userId'))
  if (!sub || sub.stripe_subscription_id !== subId) return c.json({ error: 'Not found' }, 404)
  if (!isLive(c.env)) return c.json({ ok: true, status: sub.status })
  const state = await getSubscriptionState(c.env, subId)
  await upsertSubscription(c.env.DB, {
    user_id: c.get('userId'), plan: sub.plan, status: state.status,
    stripe_customer_id: state.customerId ?? sub.stripe_customer_id, stripe_subscription_id: subId,
    current_period_end: state.currentPeriodEnd,
    cancel_at_period_end: state.cancelAtPeriodEnd ? 1 : 0,
  })
  if (state.status === 'active' || state.status === 'trialing') {
    // Dec 16: history is keyed by the Stripe invoice (same key the
    // webhook uses), so confirm + webhook + repeats show ONE payment.
    // No invoice id = no history row here; the webhook records it.
    if (state.latestInvoiceId && (state.latestInvoiceAmountPaid ?? 0) > 0) {
      await recordBillingEvent(c.env.DB, {
        user_id: c.get('userId'), type: 'invoice.paid',
        amount_cents: state.latestInvoiceAmountPaid,
        stripe_event_id: `history:stripe:${state.latestInvoiceId}`,
      })
    }
    await releaseProSignupPaymentIfEntitled(c.env, c.get('userId'))
  }
  return c.json({ ok: true, status: state.status })
})

// POST /api/billing/subscribe — start checkout for the caller's role plan.
billingRouter.post('/billing/subscribe', requireRole('pro', 'realtor'),
  rateLimit({ max: 10, windowMs: 60_000, key: 'subscribe' }), async (c) => {
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (!user) return c.json({ error: 'Not found' }, 404)
    const body = await c.req.json().catch(() => null) as any
    const plan = requestedPlan(user.role, body)
    if (!plan) return c.json({ error: 'That plan is not available for your account type.' }, 400)
    const sub = await getSubscription(c.env.DB, user.id)
    // Already subscribed → don't start a second checkout (and NEVER downgrade the row to
    // 'incomplete', which used to lock active users out of subscription-gated features).
    const storeBlock = storeRefusal(c, sub)
    if (storeBlock) return storeBlock
    if (subscriptionEntitled(sub)) {
      return c.json({ error: 'You already have an active subscription.' }, 409)
    }
    try {
      const priceId = isLive(c.env) ? await ensurePriceId(c.env, c.env.DB, plan) : undefined
      const customerId = isLive(c.env)
        ? await ensureCustomer(c.env, {
          email: user.email, name: user.full_name, customerId: sub?.stripe_customer_id,
        })
        : sub?.stripe_customer_id
      const signupPayment = user.role === 'pro' && !!user.pro_signup_payment_required
      // Dec 16, inside the claim and BEFORE Checkout: a returning
      // customer old cancelled Stripe id is cleared, so the new
      // Checkout subscription can always attach (it used to be ignored
      // and the payer stayed locked).
      if (isLive(c.env)) {
        // p453 (audit 212): a past_due/unpaid Stripe subscription still
        // exists on Stripe's side and keeps retrying its card. Checkout
        // must never mint a second live subscription beside it — close
        // the old one first, fail closed exactly like /billing/restart.
        if (sub && (!sub.source || sub.source === 'stripe') && isRealStripeSubId(sub.stripe_subscription_id)
          && (sub.status === 'past_due' || sub.status === 'unpaid' || sub.status === 'incomplete')) {
          try { await cancelSubscriptionNow(c.env, sub.stripe_subscription_id) }
          catch (e) {
            console.error('[billing] subscribe old-sub cancel', e)
            return c.json({ error: 'We could not close your old subscription with Stripe. Nothing was charged — try again in a moment.' }, 502)
          }
        }
        await upsertSubscription(c.env.DB, {
          user_id: user.id, plan, status: 'incomplete', stripe_customer_id: customerId,
          clear_stripe_subscription_id: true, source: 'stripe', cancel_at_period_end: 0,
        })
      }
      const checkout = await createCheckout(c.env, {
        plan, priceId, email: user.email, customerId,
        successUrl: `${baseUrl(c)}/billing?success=1`,
        cancelUrl: signupPayment
          ? `${baseUrl(c)}/billing?canceled=1`
          : `${baseUrl(c)}/pricing?canceled=1`,
        idempotencyKey: `wp-checkout-${user.id}-${plan}-${priceId || 'stub'}-${sub?.stripe_subscription_id || 'none'}`,
      })
      // Pre-create a pending subscription row so summary reflects intent.
      await upsertSubscription(c.env.DB, {
        user_id: user.id, plan, status: 'incomplete',
        stripe_customer_id: customerId,
      })
      return c.json({ url: checkout.url, live: checkout.live })
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Stripe checkout failed'
      console.error('[billing] subscribe', msg)
      return c.json({ error: msg }, 502)
    }
  })

// POST /api/billing/stub-activate — local stub only: marks the pending subscription active.
billingRouter.post('/billing/stub-activate', requireRole('pro', 'realtor'), async (c) => {
  if (isProductionEnv(c.env)) {
    return c.json({ error: stripeProductionBlockReason(c.env) || 'Stub billing is disabled in production.' }, 403)
  }
  if (isLive(c.env)) return c.json({ error: 'Not available in live billing mode' }, 403)
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const stubBody = await c.req.json().catch(() => null) as any
  const chosen = stubBody?.plan ? requestedPlan(user.role, stubBody) : null
  if (stubBody?.plan && !chosen) {
    return c.json({ error: 'That plan is not available for your account type.' }, 400)
  }
  const existingSub = await getSubscription(c.env.DB, user.id)
  const plan: PlanKey = chosen ?? ((existingSub?.plan && PLANS[existingSub.plan as PlanKey])
    ? existingSub.plan as PlanKey : planForRole(user.role))
  const days = PLANS[plan].interval === 'year' ? 365 : 30
  const periodEnd = new Date(Date.now() + days * 86_400_000).toISOString()
  await upsertSubscription(c.env.DB, {
    user_id: user.id, plan, status: 'active',
    stripe_customer_id: 'cus_stub',
    stripe_subscription_id: 'sub_stub_' + user.id.slice(0, 8), current_period_end: periodEnd,
  })
  await recordBillingEvent(c.env.DB, { user_id: user.id, type: 'stub.activated', amount_cents: await planPriceCents(c.env.DB, plan) })
  await releaseProSignupPaymentIfEntitled(c.env, user.id)
  {
    const amount = await planPriceCents(c.env.DB, plan)
    await processPaidInvoiceForRepresentative(c.env, {
      id: `in_stub_${user.id.slice(0, 8)}`,
      subscription: 'sub_stub_' + user.id.slice(0, 8),
      payment_intent: `pi_stub_${user.id.slice(0, 8)}`,
      amount_paid: amount,
      billing_reason: 'subscription_create',
      period_start: Math.floor(Date.now() / 1000),
      period_end: Math.floor(Date.parse(periodEnd) / 1000),
    })
  }
  return c.json({ ok: true })
})

// POST /api/billing/apple-verify { apple_transaction_jws | apple_transaction }
// Lands a signed-in pro's Apple purchase (first purchase outside signup,
// resubscribe, Restore Purchases) through the unified doorway. Duplicate
// transactions dedupe inside applyPaidPeriod.
billingRouter.post('/billing/apple-verify', requireRole('pro', 'realtor'), async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const body = await c.req.json().catch(() => null) as any
  const resolved = await resolveAppleTransaction(c.env, body ?? {})
  if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
  const txn = resolved.txn
  const priorPeriod = await getPaymentPeriodByExternalPaymentId(c.env.DB, txn.transactionId)
  if (priorPeriod && priorPeriod.user_id !== user.id) {
    return c.json({ error: 'That purchase belongs to a different account.' }, 409)
  }
  // p368: same original-subscription tie complete-signup checks. The
  // owner restoring or renewing passes; a different account presenting
  // a later renewal of somebody else's subscription does not activate.
  if (await appleSubscriptionBelongsToAnother(c.env.DB, txn.originalTransactionId, user.id)) {
    return c.json({ error: APPLE_OTHER_ACCOUNT_ERROR }, 409)
  }
  // Same role-plan guard complete-signup applies: a purchase only ever
  // lands the plan family the signed-in account's role pays for, so a
  // cross-role Restore can never put a Realtor on a Pro plan or back.
  const planMatchesRole = user.role === 'realtor'
    ? txn.plan === 'realtor_monthly'
    : txn.plan === 'pro_monthly' || txn.plan === 'pro_annual'
  if (!planMatchesRole) {
    return c.json({ error: user.role === 'realtor' ? 'That purchase does not match a Realtor plan.' : 'That purchase does not match a Pro plan.' }, 400)
  }
  const res = await applyPaidPeriod(c.env, {
    userId: user.id,
    source: 'apple',
    externalSubscriptionId: txn.originalTransactionId,
    externalPaymentId: txn.transactionId,
    plan: txn.plan,
    amountCents: txn.amountCents,
    periodStart: txn.periodStart,
    periodEnd: txn.periodEnd,
    environment: txn.environment,
  })
  await releaseProSignupPaymentIfEntitled(c.env, user.id)
  const sub = await getSubscription(c.env.DB, user.id).catch(() => null)
  return c.json({
    ok: true, duplicate: res.duplicate, plan: txn.plan,
    status: sub?.status ?? null, current_period_end: sub?.current_period_end ?? null,
  })
})

// POST /api/billing/google-verify { google_purchase_token, google_purchase? }
// Lands a signed-in pro's Google Play purchase (first purchase outside
// signup, resubscribe, Restore Purchases) through the unified doorway —
// the mirror of /billing/apple-verify. The purchase is verified with
// Google's Play Developer API before anything lands; duplicate purchases
// dedupe inside applyPaidPeriod.
billingRouter.post('/billing/google-verify', requireRole('pro', 'realtor'), async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  const body = await c.req.json().catch(() => null) as any
  const resolved = await resolveGoogleTransaction(c.env, body ?? {})
  if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status)
  const txn = resolved.txn
  const priorPeriod = await getPaymentPeriodByExternalPaymentId(c.env.DB, txn.orderId)
  if (priorPeriod && priorPeriod.user_id !== user.id) {
    return c.json({ error: 'That purchase belongs to a different account.' }, 409)
  }
  // p368 tie, Google side: one purchase token belongs to one account.
  // The owner restoring or renewing passes; a different account
  // presenting a later renewal of somebody else's subscription does not.
  if (await googleSubscriptionBelongsToAnother(c.env.DB, txn.purchaseToken, user.id)) {
    return c.json({ error: GOOGLE_OTHER_ACCOUNT_ERROR }, 409)
  }
  // Same role-plan guard complete-signup applies.
  const planMatchesRole = user.role === 'realtor'
    ? txn.plan === 'realtor_monthly'
    : txn.plan === 'pro_monthly' || txn.plan === 'pro_annual'
  if (!planMatchesRole) {
    return c.json({ error: user.role === 'realtor' ? 'That purchase does not match a Realtor plan.' : 'That purchase does not match a Pro plan.' }, 400)
  }
  const res = await applyPaidPeriod(c.env, {
    userId: user.id,
    source: 'google',
    externalSubscriptionId: txn.purchaseToken,
    externalPaymentId: txn.orderId,
    plan: txn.plan,
    amountCents: txn.amountCents,
    periodStart: txn.periodStart,
    periodEnd: txn.periodEnd,
    environment: txn.environment,
  })
  await releaseProSignupPaymentIfEntitled(c.env, user.id)
  const sub = await getSubscription(c.env.DB, user.id).catch(() => null)
  return c.json({
    ok: true, duplicate: res.duplicate, plan: txn.plan,
    status: sub?.status ?? null, current_period_end: sub?.current_period_end ?? null,
  })
})

// A billing event belongs in the customer's payment history only when it
// records money actually moving (or a payment attempt failing): a paid
// invoice, a verified store-rail paid period (subscription.active), a
// failed payment, or a refund. Everything else in billing_events is
// internal bookkeeping.
export function isCustomerFinancialEvent(type: string): boolean {
  if (type === 'invoice.paid' || type === 'invoice.payment_succeeded') return true
  if (type === 'invoice.payment_failed') return true
  if (type === 'subscription.active') return true
  if (type.includes('refund')) return true
  return false
}

// GET /api/billing/summary — plan, status, renewal, history. price_cents is the CURRENT
// effective plan price (admin overrides applied) — i.e. what the next billing cycle charges.
billingRouter.get('/billing/summary', async (c) => {
  let sub = await getSubscription(c.env.DB, c.get('userId'))
  if (isLive(c.env) && (!sub?.source || sub.source === 'stripe') && isRealStripeSubId(sub?.stripe_subscription_id)) {
    try {
      const state = await getSubscriptionState(c.env, sub!.stripe_subscription_id)
      const cancelFlag = state.cancelAtPeriodEnd ? 1 : 0
      // #232: the plan itself resyncs too — a missed webhook used to
      // leave the wrong plan on the summary forever. The Stripe
      // price is the truth; resolve it to one of our plans and heal
      // the row (a pending switch that has now landed is cleared).
      const resyncedPlan = state.priceId
        ? await resolvePlanForPriceId(c.env, c.env.DB, state.priceId).catch(() => null)
        : null
      const planChanged = !!resyncedPlan && resyncedPlan !== sub!.plan
      if (
        state.status !== sub!.status
        || state.currentPeriodEnd !== sub!.current_period_end
        || cancelFlag !== (sub!.cancel_at_period_end ? 1 : 0)
        || planChanged
      ) {
        await upsertSubscription(c.env.DB, {
          user_id: c.get('userId'), plan: planChanged ? resyncedPlan! : sub!.plan, status: state.status,
          stripe_customer_id: state.customerId ?? sub!.stripe_customer_id,
          stripe_subscription_id: sub!.stripe_subscription_id,
          current_period_end: state.currentPeriodEnd,
          cancel_at_period_end: cancelFlag,
        })
        if (planChanged && sub!.pending_plan && sub!.pending_plan === resyncedPlan) {
          await clearPendingPlanChange(c.env.DB, c.get('userId'))
        }
        sub = await getSubscription(c.env.DB, c.get('userId'))
      }
    } catch (e) { console.error('[billing summary sync]', e) }
  }
  const events = await listBillingEvents(c.env.DB, c.get('userId'))
  const plan = (sub && PLANS[sub.plan as PlanKey]) ? sub.plan as PlanKey : undefined
  const priceCents = plan ? await planPriceCents(c.env.DB, plan) : null
  const pendingPlan = (sub?.pending_plan && PLANS[sub.pending_plan as PlanKey])
    ? sub.pending_plan as PlanKey : undefined
  const pendingPriceCents = pendingPlan ? await planPriceCents(c.env.DB, pendingPlan) : null
  // p453 (audit 232): for an Apple/Google member the store sets the
  // renewal price — never present our Stripe plan price as their next
  // charge.
  const nextBaseCents = storeManagedSubscription(sub) ? null : (pendingPriceCents ?? priceCents)
  // Live/production: hide generic stub rows as unpaid. Complimentary grants
  // (sub_stub_comp_*) stay visible/active so granted accounts are not trapped on Billing.
  // Judge the row by the rail that paid last (sub.source): an Apple/Google row
  // is judged by its external id, so a leftover stub Stripe id from the
  // stub-mode era cannot hide a real Apple/Google membership.
  const railSubId = sub && sub.source && sub.source !== 'stripe'
    ? ((sub as any).external_id ?? null)
    : (sub?.stripe_subscription_id ?? null)
  const stubBlocked = !!(
    sub
    && (isLive(c.env) || isProductionEnv(c.env))
    && !isRealStripeSubId(railSubId)
    && !isComplimentarySubId(railSubId)
  )
  const effectiveStatus = stubBlocked ? 'none' : effectiveSubscriptionStatus(sub)
  if (c.get('role') === 'pro' && (effectiveStatus === 'active' || effectiveStatus === 'trialing')) {
    try {
      await releaseProSignupPaymentIfEntitled(c.env, c.get('userId'))
    } catch (e) { console.error('[billing] signup payment release', e) }
  }
  return c.json({
    subscription: sub ? {
      plan: sub.plan, plan_label: plan ? PLANS[plan].label : null,
      price_cents: priceCents,
      next_charge_cents: nextBaseCents,
      interval: plan ? PLANS[plan].interval : null,
      status: effectiveStatus,
      current_period_end: stubBlocked ? null : sub.current_period_end,
      cancel_at_period_end: stubBlocked ? false : !!sub.cancel_at_period_end,
      pending_plan: pendingPlan ?? null,
      pending_plan_effective_at: pendingPlan ? (sub?.pending_plan_effective_at ?? null) : null,
      pending_plan_price_cents: pendingPriceCents,
      pending_plan_interval: pendingPlan ? PLANS[pendingPlan].interval : null,
      requires_live_checkout: stubBlocked,
      source: sub.source ?? null,
    } : null,
    // Customer-facing history = verified financial transactions only.
    // Test-mode activations (stub.*), internal audit rows (cross-rail
    // overlap), plan-change bookkeeping, and Stripe lifecycle mirrors stay
    // in billing_events for internal auditing but are never shown here.
    history: events
      .filter((e: any) => isCustomerFinancialEvent(String(e.type || '')))
      .map((e: any) => ({ type: e.type, amount_cents: e.amount_cents, created_at: e.created_at })),
    mode: isLive(c.env) ? 'live' : 'stub',
  })
})

// GET /api/billing/history?limit=&offset= — the caller's full customer
// billing history, a page at a time (Dec 17). Read-only: the summary
// above keeps its older shape for older app builds, and nothing here
// touches a subscription, a charge, or a refund. Receipts come from a
// Stripe GET of the caller's own paid invoice; see services/billingHistory.
billingRouter.get('/billing/history',
  rateLimit({ max: 30, windowMs: 60_000, key: 'billing-history' }), async (c) => {
    const { limit, offset } = billingHistoryPageParams(c.req.query('limit'), c.req.query('offset'))
    return c.json(await customerBillingHistoryPage(c.env, c.get('userId'), limit, offset))
  })

// POST /api/billing/plan-change { plan } — schedule a monthly<->annual switch at the
// next renewal (Gabriel's rule: never double-charge, switch deferred, cancellable).
// p411: a Stripe Subscription Schedule keeps the paid period exactly as it is and
// starts the new price when it ends. The price is NEVER swapped on the subscription
// itself: Stripe resets the billing date on an interval change even with
// proration_behavior=none, which gave a paid month a year-long period in staging.
// Nothing is charged now; the local plan flips when the renewal invoice is paid
// (see applyPendingPlanIfDue in the webhook). Stripe is written first, so an API
// failure leaves no local pending plan claiming a switch Stripe never accepted.
billingRouter.post('/billing/plan-change', requireRole('pro', 'realtor'),
  rateLimit({ max: 10, windowMs: 60_000, key: 'plan-change' }), async (c) => {
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (!user) return c.json({ error: 'Not found' }, 404)
    const body = await c.req.json().catch(() => null) as any
    if (!body?.plan) return c.json({ error: 'Choose a plan to switch to.' }, 400)
    const plan = requestedPlan(user.role, body)
    if (!plan) return c.json({ error: 'That plan is not available for your account type.' }, 400)
    const sub = await getSubscription(c.env.DB, user.id)
    if (!subscriptionEntitled(sub)) {
      return c.json({ error: 'You need an active subscription before you can switch plans.' }, 409)
    }
    if (sub!.plan === plan) return c.json({ error: 'You are already on that plan.' }, 400)
    const storeBlock = storeRefusal(c, sub)
    if (storeBlock) return storeBlock
    if (sub.cancel_at_period_end) {
      return c.json({ error: 'Your subscription is set to cancel at the end of this period. Restart it before switching plans.' }, 409)
    }
    // p453 (audit 248): a complimentary/stub row has no Stripe schedule
    // and no renewal invoice will ever land a pending flip — it would
    // show "switch scheduled" forever. Flip the plan label now and keep
    // the granted period exactly as it is. (Store rows were refused
    // above; real Stripe rows take the schedule path below.)
    if (!isRealStripeSubId(sub.stripe_subscription_id)) {
      await upsertSubscription(c.env.DB, {
        user_id: user.id, plan, status: sub.status,
        stripe_customer_id: sub.stripe_customer_id ?? undefined,
        stripe_subscription_id: sub.stripe_subscription_id ?? undefined,
        current_period_end: sub.current_period_end,
        cancel_at_period_end: sub.cancel_at_period_end ? 1 : 0,
        source: sub.source ?? undefined,
      })
      await clearPendingPlanChange(c.env.DB, user.id)
      await recordBillingEvent(c.env.DB, { user_id: user.id, type: 'plan_change.applied', amount_cents: 0 })
      return c.json({ ok: true, pending_plan: null, applied_plan: plan, effective_at: sub.current_period_end ?? null })
    }
    let effectiveAt: string | null = sub.current_period_end ?? null
    if (isRealStripeSubId(sub.stripe_subscription_id)) {
      if (!isLive(c.env)) {
        const block = stripeProductionBlockReason(c.env)
        return c.json({ error: block || 'Billing is not configured for production.', live: false }, 503)
      }
      try {
        const priceId = await ensurePriceId(c.env, c.env.DB, plan)
        const scheduled = await scheduleSubscriptionPriceChange(
          c.env, sub.stripe_subscription_id!, priceId, PLANS[plan].interval)
        // Stripe's own paid-period end, not a possibly stale local copy.
        effectiveAt = scheduled.effectiveAt
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Stripe plan change failed'
        console.error('[billing] plan-change', msg)
        const code = (e as any)?.code
        return c.json({ error: msg }, code === 'cancel_at_period_end' || code === 'not_active' ? 409 : 502)
      }
    }
    await setPendingPlanChange(c.env.DB, user.id, plan, effectiveAt)
    const priceCents = await planPriceCents(c.env.DB, plan)
    await recordBillingEvent(c.env.DB, { user_id: user.id, type: 'plan_change.scheduled', amount_cents: priceCents })
    return c.json({
      ok: true, pending_plan: plan, pending_plan_price_cents: priceCents,
      pending_plan_interval: PLANS[plan].interval,
      effective_at: effectiveAt,
    })
  })

// POST /api/billing/cancel-plan-change — undo a scheduled switch before it lands:
// p411: the schedule is released, which leaves the subscription billing the price
// it already has (no item write, so the paid period cannot move), and only then
// does the local pending flag clear. No schedule on Stripe is already undone.
billingRouter.post('/billing/cancel-plan-change', requireRole('pro', 'realtor'),
  rateLimit({ max: 10, windowMs: 60_000, key: 'plan-change-cancel' }), async (c) => {
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (!user) return c.json({ error: 'Not found' }, 404)
    const sub = await getSubscription(c.env.DB, user.id)
    const storeBlock = storeRefusal(c, sub)
    if (storeBlock) return storeBlock
    if (!sub?.pending_plan) return c.json({ error: 'There is no scheduled plan change to cancel.' }, 400)
    if (isRealStripeSubId(sub.stripe_subscription_id)) {
      if (!isLive(c.env)) {
        const block = stripeProductionBlockReason(c.env)
        return c.json({ error: block || 'Billing is not configured for production.', live: false }, 503)
      }
      try {
        await releaseSubscriptionSchedule(c.env, sub.stripe_subscription_id!)
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Stripe plan change failed'
        console.error('[billing] cancel-plan-change', msg)
        return c.json({ error: msg }, 502)
      }
    }
    await clearPendingPlanChange(c.env.DB, user.id)
    await recordBillingEvent(c.env.DB, { user_id: user.id, type: 'plan_change.canceled', amount_cents: 0 })
    return c.json({ ok: true })
  })

// POST /api/billing/restart — bring a subscription back without re-entering a card.
//   · Pending cancellation (still active, ends at period close) → resume it.
//   · Fully ended (cancelled, or lapsed because the card stopped charging) → start a new
//     subscription charged immediately to the card on file. If the card can't be charged
//     (or there is none), respond 402 { needs_card: true } so the UI opens the add-card modal.
billingRouter.post('/billing/restart', requireRole('pro', 'realtor'),
  rateLimit({ max: 10, windowMs: 60_000, key: 'restart-sub' }), async (c) => {
    const user = await getUserById(c.env.DB, c.get('userId'))
    if (!user) return c.json({ error: 'Not found' }, 404)
    const sub = await getSubscription(c.env.DB, c.get('userId'))
    if (!sub) return c.json({ error: 'No previous subscription — use Subscribe instead.' }, 404)
    const storeBlock = storeRefusal(c, sub)
    if (storeBlock) return storeBlock
    const plan: PlanKey = PLANS[sub.plan as PlanKey] ? sub.plan as PlanKey : planForRole(user.role)

    if (!isLive(c.env)) {
      // Same guard as create-subscription / stub-activate: never mint sub_stub_* in production.
      const block = stripeProductionBlockReason(c.env)
      if (block || isProductionEnv(c.env)) {
        return c.json({ error: block || 'Billing is not configured for production.', live: false }, 503)
      }
      // Local/staging stub only.
      const periodEnd = new Date(Date.now() + (PLANS[plan].interval === 'year' ? 365 : 30) * 86_400_000).toISOString()
      await upsertSubscription(c.env.DB, {
        user_id: user.id, plan, status: 'active', stripe_customer_id: 'cus_stub',
        stripe_subscription_id: 'sub_stub_' + user.id.slice(0, 8), current_period_end: periodEnd,
      })
      await recordBillingEvent(c.env.DB, { user_id: user.id, type: 'stub.activated', amount_cents: await planPriceCents(c.env.DB, plan) })
      await releaseProSignupPaymentIfEntitled(c.env, user.id)
      return c.json({ ok: true, status: 'active' })
    }

    // Production (and any live env): restart requires a real Stripe subscription id — never affirm stubs.
    if (isProductionEnv(c.env) && !isRealStripeSubId(sub.stripe_subscription_id)) {
      return c.json({
        error: 'A real Stripe subscription is required. Subscribe again from Billing.',
        needs_subscribe: true,
      }, 402)
    }

    const active = subscriptionEntitled(sub)
    const realStripeId = isRealStripeSubId(sub.stripe_subscription_id)

    // Still active but set to cancel → just un-cancel.
    if (active && sub.cancel_at_period_end) {
      if (realStripeId) await resumeSubscription(c.env, sub.stripe_subscription_id)
      await upsertSubscription(c.env.DB, {
        user_id: user.id, plan, status: sub.status, cancel_at_period_end: 0,
        current_period_end: sub.current_period_end,
      })
      await releaseProSignupPaymentIfEntitled(c.env, user.id)
      return c.json({ ok: true, resumed: true, status: sub.status })
    }
    if (active) {
      await releaseProSignupPaymentIfEntitled(c.env, user.id)
      return c.json({ ok: true, status: sub.status }) // nothing to restart
    }

    const customerId = await ensureCustomer(c.env, {
      email: user.email, name: user.full_name, customerId: sub.stripe_customer_id,
    })
    if (customerId !== sub.stripe_customer_id) {
      await upsertSubscription(c.env.DB, {
        user_id: user.id, plan, status: sub.status, stripe_customer_id: customerId,
        current_period_end: sub.current_period_end,
      })
    }
    // Pick the card on file: the customer's default, else the old subscription's card, else any.
    const subDefault = realStripeId ? await getSubscriptionDefaultPm(c.env, sub.stripe_subscription_id) : null
    const cards = await listPaymentMethods(c.env, customerId, subDefault)
    const pm = (cards.find((card) => card.default) || cards[0])?.id
    if (!pm) {
      return c.json({ error: 'No card on file — add a card to restart your subscription.', needs_card: true }, 402)
    }
    // End the old Stripe subscription first — a past_due/unpaid sub still exists on
    // Stripe's side, and creating a new one without closing it would double-bill.
    if (realStripeId) {
      try { await cancelSubscriptionNow(c.env, sub.stripe_subscription_id) }
      catch (e) {
        // p362: never charge a new subscription while the old one may
        // still be live on Stripe. Already-canceled/missing is tolerated
        // inside cancelSubscriptionNow; anything else fails closed.
        console.error('[billing] restart old-sub cancel', e)
        return c.json({ error: 'We could not close your old subscription with Stripe. Nothing was charged — try again in a moment.' }, 502)
      }
    }
    const priceId = await ensurePriceId(c.env, c.env.DB, plan)
    let created
    try {
      created = await createSubscriptionWithCard(c.env, { customerId, priceId, paymentMethod: pm, idempotencyKey: `wp-restart-${user.id}-${plan}-${priceId}-${sub.stripe_subscription_id || 'none'}` })
    } catch (err: any) {
      console.error('[billing] restart charge failed', err?.message)
      return c.json({ error: 'Your card on file could not be charged — add a new card and try again.', needs_card: true }, 402)
    }
    await upsertSubscription(c.env.DB, {
      user_id: user.id, plan, status: created.status, stripe_customer_id: customerId,
      stripe_subscription_id: created.subscriptionId, current_period_end: created.currentPeriodEnd, cancel_at_period_end: 0,
      source: 'stripe',
    })
    if (created.status === 'active' || created.status === 'trialing') {
      await recordBillingEvent(c.env.DB, { user_id: user.id, type: 'subscription.restarted', amount_cents: await planPriceCents(c.env.DB, plan) })
      await releaseProSignupPaymentIfEntitled(c.env, user.id)
      return c.json({ ok: true, status: created.status })
    }
    // #249: an unfinished Stripe subscription (incomplete — a bank
    // debit still clearing, or a step the member must finish) is not
    // a completed restart. Report it honestly instead of ok:true.
    return c.json({
      ok: false, status: created.status, needs_action: true,
      error: 'Your restart is not finished yet — your bank or card still has a step to complete. Check Billing again in a few minutes, or add a different card and try again.',
    }, 402)
  })

// POST /api/billing/cancel — cancel at period end.
billingRouter.post('/billing/cancel', async (c) => {
  const sub = await getSubscription(c.env.DB, c.get('userId'))
  if (!sub) return c.json({ error: 'No active subscription' }, 404)
  // Dec 16: never mark a local cancel for Apple/Google — the store
  // would keep renewing while we told the member it would not.
  const storeBlock = storeRefusal(c, sub)
  if (storeBlock) return storeBlock
  if (!subscriptionEntitled(sub)) return c.json({ error: 'No active subscription to cancel.' }, 400)
  if (isLive(c.env) && isRealStripeSubId(sub.stripe_subscription_id)) {
    try {
      await cancelSubscription(c.env, sub.stripe_subscription_id)
    } catch (err: any) {
      console.error('[billing] cancel stripe', err?.message)
      return c.json({ error: err?.message || 'Could not cancel with Stripe. Try again.' }, 502)
    }
  }
  await upsertSubscription(c.env.DB, {
    user_id: c.get('userId'), plan: sub.plan, status: sub.status, cancel_at_period_end: 1,
  })
  // p411: cancelling released the Stripe schedule, so no pending switch
  // may keep showing (a later restart resumes the current plan).
  await clearPendingPlanChange(c.env.DB, c.get('userId'))
  // #246: tell the member the cancellation is scheduled — once per
  // billing period. The webhook transition dedupes on the same period
  // end, so a cancel that also arrives from Stripe can't double-send.
  try {
    const periodEnd = typeof sub.current_period_end === 'string' ? sub.current_period_end : ''
    if (periodEnd) {
      const already = await notificationExistsWithPayloadValue(
        c.env.DB, c.get('userId'), 'subscription_cancelling', 'period_end', periodEnd,
      )
      if (!already) {
        await createNotification(c.env, c.get('userId'), 'subscription_cancelling', {
          subscription_id: String(sub.stripe_subscription_id ?? ''), period_end: periodEnd, source: 'billing',
        })
      }
    }
  } catch (err) { console.warn('[billing] cancelling notify failed', err) }
  return c.json({ ok: true })
})

// POST /api/billing/portal — Stripe customer portal link.
billingRouter.post('/billing/portal', async (c) => {
  const user = await getUserById(c.env.DB, c.get('userId'))
  if (!user) return c.json({ error: 'Not found' }, 404)
  // p453 (audit 229): homeowners are never billed — opening a portal
  // would mint them a Stripe customer and a billing record for nothing.
  if (user.role !== 'pro' && user.role !== 'realtor') {
    return c.json({ error: 'Property owners are not billed for WorkinPros.' }, 403)
  }
  if (!isLive(c.env)) {
    return c.json({ url: `${baseUrl(c)}/billing?stub_portal=1`, live: false })
  }
  const sub = await getSubscription(c.env.DB, user.id)
  const storeBlock = storeRefusal(c, sub)
  if (storeBlock) return storeBlock
  // Upgrade stub customers to a real Stripe customer before opening the portal.
  const customerId = await ensureCustomer(c.env, {
    email: user.email, name: user.full_name, customerId: sub?.stripe_customer_id,
  })
  if (!isRealStripeCustomerId(customerId)) {
    return c.json({ error: 'No billing account yet — subscribe first.' }, 404)
  }
  if (!sub || sub.stripe_customer_id !== customerId) {
    await upsertSubscription(c.env.DB, {
      user_id: user.id,
      plan: sub?.plan || planForRole(user.role),
      status: sub?.status || 'incomplete',
      stripe_customer_id: customerId,
      current_period_end: sub?.current_period_end ?? null,
    })
  }
  try {
    const url = await createPortal(c.env, customerId, `${baseUrl(c)}/billing`)
    return c.json({ url, live: true })
  } catch (err: any) {
    console.error('[billing] portal', err?.message)
    return c.json({ error: err?.message || 'Could not open billing portal.' }, 502)
  }
})

// GET /api/me/payments — legacy booking_payments ledger (read-only). Job money is P2P in Messages.
billingRouter.get('/me/payments', async (c) => {
  const role = c.get('role')
  const rows = await listBookingPaymentsForUser(c.env.DB, c.get('userId'), role)
  const shaped = rows.map((r: any) => {
    const proNet = r.amount_cents - r.platform_fee_cents
    return {
      booking_id: r.booking_id,
      title: r.title, category: r.category,
      booking_status: r.booking_status,
      amount_cents: r.amount_cents,
      platform_fee_cents: r.platform_fee_cents,
      pro_net_cents: proNet,
      charge_status: r.charge_status,
      payout_status: r.payout_status,
      captured_at: r.captured_at, released_at: r.released_at, refunded_at: r.refunded_at,
      created_at: r.created_at,
    }
  })
  const sum = (f: (r: any) => boolean, v: (r: any) => number) =>
    shaped.filter(f).reduce((a, r) => a + v(r), 0)
  const totals = role === 'pro' ? {
    released_cents: sum((r) => r.payout_status === 'released', (r) => r.pro_net_cents),
    held_cents: 0,
    pending_onboarding_cents: 0,
  } : {
    paid_cents: sum((r) => r.charge_status === 'captured', (r) => r.amount_cents),
    held_cents: 0,
    refunded_cents: sum((r) => r.charge_status === 'refunded', (r) => r.amount_cents),
  }
  return c.json({
    payments: shaped, totals,
    connect_onboarded: false,
    connect_retired: true,
    live: isLive(c.env),
  })
})

// POST /api/connect/onboard — retired (job payouts are peer-to-peer in Messages).
billingRouter.post('/connect/onboard', requireRole('pro'), async (c) => {
  return c.json({ error: CONNECT_RETIRED }, 410)
})

// POST /api/connect/embedded-session — retired.
billingRouter.post('/connect/embedded-session', requireRole('pro'), async (c) => {
  return c.json({ error: CONNECT_RETIRED }, 410)
})

// POST /api/webhooks/stripe — verified Stripe events (source of truth for subscription state).
billingRouter.post('/webhooks/stripe', async (c) => {
  const sig = c.req.header('Stripe-Signature') ?? ''
  const raw = await c.req.text()
  const ok = await verifyWebhook(c.env, raw, sig)
  if (!ok) return c.json({ error: 'Invalid signature' }, 400)

  let event: any
  try { event = JSON.parse(raw) } catch { return c.json({ error: 'Bad payload' }, 400) }

  // Mode mismatch is not a financial event. Reject before billing_events so a
  // test payload cannot become a successful production write, or the reverse.
  if (!webhookEventLivemodeAllowed(c.env, event.livemode)) {
    return c.json({ received: true, ignored: 'livemode' })
  }

  // Idempotency: skip if we've already recorded this event id.
  const fresh = await recordBillingEvent(c.env.DB, {
    stripe_event_id: event.id, type: event.type,
    amount_cents: event?.data?.object?.amount_total ?? event?.data?.object?.amount_paid ?? null,
    payload: webhookEventSummary(event),
  })
  if (!fresh) return c.json({ received: true, duplicate: true })

  // If handling fails after the idempotency record was written, release the record and
  // return 500 — otherwise Stripe's retry would be treated as a duplicate and the event
  // (e.g. a subscription status change) would be lost forever.
  try {
    await handleStripeEvent(c, event)
  } catch (err) {
    console.error('[webhook]', event.type, err)
    await c.env.DB.prepare('DELETE FROM billing_events WHERE stripe_event_id = ?')
      .bind(event.id).run().catch(() => {})
    return c.json({ error: 'Handler failed' }, 500)
  }
  return c.json({ received: true })
})

async function applyVerifiedSubscriptionState(
  env: Env, stripeSubId: string, status: string, periodEnd?: string | null, cancelAtPeriodEnd?: number,
): Promise<void> {
  await setSubscriptionStatusByStripeId(env.DB, stripeSubId, status, periodEnd, cancelAtPeriodEnd)
  await releaseProSignupPaymentForStripeStatus(env.DB, stripeSubId, status)
}

/** p362: Stripe does not guarantee webhook order, so a status event's
 * payload may already be history. Membership state comes from retrieving
 * the subscription as it is NOW, never from the stale payload. A missing
 * subscription moves nothing; a transient Stripe failure throws, which
 * releases the event record above so Stripe's retry can land it. */
async function syncCurrentStripeSubscription(
  env: Env, stripeSubId: string,
): Promise<Awaited<ReturnType<typeof getSubscriptionState>> | null> {
  if (!stripeSubId) return null
  let state: Awaited<ReturnType<typeof getSubscriptionState>>
  try {
    state = await getSubscriptionState(env, stripeSubId)
  } catch (e) {
    if (/No such subscription/i.test(e instanceof Error ? e.message : '')) return null
    throw e
  }
  await applyVerifiedSubscriptionState(
    env, stripeSubId, state.status, state.currentPeriodEnd, state.cancelAtPeriodEnd ? 1 : 0,
  )
  return state
}

async function handleStripeEvent(c: { env: Env }, event: any): Promise<void> {
  const obj = event?.data?.object ?? {}
  if (
    event.type === 'customer.subscription.updated'
    || event.type === 'customer.subscription.created'
    || event.type === 'customer.subscription.deleted'
  ) {
    // Current Stripe state only (p362): an old updated/deleted event
    // arriving after a renewal must not cancel the paid membership, and
    // a genuinely canceled subscription still retrieves as canceled.
    if (obj.id) {
      // #246: capture the local state before the sync so the money
      // notices fire on the transition, not on every replayed event.
      const prior = await getSubscriptionByStripeId(c.env.DB, String(obj.id)).catch(() => null)
      const state = await syncCurrentStripeSubscription(c.env, String(obj.id))
      try {
        if (state && prior?.user_id) {
          if (state.cancelAtPeriodEnd && !prior.cancel_at_period_end && state.currentPeriodEnd) {
            const already = await notificationExistsWithPayloadValue(
              c.env.DB, prior.user_id, 'subscription_cancelling', 'period_end', String(state.currentPeriodEnd),
            )
            if (!already) {
              await createNotification(c.env, prior.user_id, 'subscription_cancelling', {
                subscription_id: String(obj.id), period_end: String(state.currentPeriodEnd), source: 'stripe',
              })
            }
          }
          if (state.status === 'canceled' && prior.status !== 'canceled') {
            const already = await notificationExistsWithPayloadValue(
              c.env.DB, prior.user_id, 'subscription_ended', 'subscription_id', String(obj.id),
            )
            if (!already) {
              await createNotification(c.env, prior.user_id, 'subscription_ended', {
                subscription_id: String(obj.id), source: 'stripe',
              })
            }
          }
        }
      } catch (err) { console.warn('[webhook] subscription notice failed', err) }
    }
  } else if (event.type === 'invoice.payment_failed') {
    const subId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id
    // Current state first: a failure notice for an invoice that has since
    // been paid must not mark the membership past_due again.
    const current = subId ? await syncCurrentStripeSubscription(c.env, String(subId)) : null
    if (current && (current.status === 'active' || current.status === 'trialing' || current.status === 'canceled')) return
    // Tell the subscription owner — once per invoice. Stripe retries the
    // same invoice and re-sends this event for each attempt, so an
    // existing notice carrying this invoice id means they already know.
    if (subId) {
      try {
        const sub = await getSubscriptionByStripeId(c.env.DB, subId)
        const invoiceId = typeof obj.id === 'string' && obj.id ? obj.id
          : (typeof event.id === 'string' ? event.id : '')
        if (sub?.user_id) {
          // Customer history lists by user; the idempotency row arrived
          // without one (Dec 16).
          await c.env.DB.prepare('UPDATE billing_events SET user_id = ? WHERE stripe_event_id = ?')
            .bind(sub.user_id, event.id).run().catch(() => {})
        }
        // p453 (audit 221): the history row for a failed payment must
        // show the amount that was actually due, not $0 — and one row
        // per invoice, not one per Stripe retry. A retry's row is kept
        // for audit under a type customer history never lists.
        if (sub?.user_id && invoiceId) {
          const due = Number(obj.amount_due ?? obj.amount_total ?? 0)
          if (due > 0) {
            await c.env.DB.prepare('UPDATE billing_events SET amount_cents = ? WHERE stripe_event_id = ?')
              .bind(due, event.id).run().catch(() => {})
          }
          const prior = await c.env.DB.prepare(
            "SELECT id FROM billing_events WHERE user_id = ? AND type = 'invoice.payment_failed' AND stripe_event_id != ? AND payload LIKE ? LIMIT 1",
          ).bind(sub.user_id, event.id, '%"id":"' + invoiceId + '"%').first<any>().catch(() => null)
          if (prior) {
            await c.env.DB.prepare("UPDATE billing_events SET type = 'invoice.payment_failed.retry' WHERE stripe_event_id = ?")
              .bind(event.id).run().catch(() => {})
          }
        }
        if (sub?.user_id && invoiceId) {
          const already = await notificationExistsWithPayloadValue(
            c.env.DB, sub.user_id, 'payment_failed', 'invoice_id', invoiceId,
          )
          if (!already) {
            await createNotification(c.env, sub.user_id, 'payment_failed', {
              invoice_id: invoiceId, source: 'stripe',
            })
          }
        }
      } catch (err) { console.warn('[webhook] payment_failed notify failed', err) }
    }
  } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_succeeded') {
    const subRaw = obj.subscription ?? obj.parent?.subscription_details?.subscription
    const subId = typeof subRaw === 'string' ? subRaw : subRaw?.id
    // The payment below is real whenever it happened, but the membership
    // takes Stripe's current state: a delayed paid invoice must not
    // reactivate a subscription that has since been canceled.
    if (subId) await syncCurrentStripeSubscription(c.env, String(subId))
    // Deferred plan switch: if this invoice pays for the renewal period, the
    // scheduled plan becomes current BEFORE the period + commissions record.
    // p411: not best-effort — a failed flip throws, the idempotency row is
    // released above, and Stripe's retry lands the whole invoice again
    // instead of ledgering the new period under the old plan. The flip is
    // judged by the period this invoice actually pays for, never by the
    // delivery time, so a delayed old invoice cannot flip a switch early
    // and a replay after the flip finds no pending plan.
    if (subId) {
      const lineStart = (obj as any)?.lines?.data?.[0]?.period?.start ?? (obj as any)?.period_start
      if (lineStart) {
        const flipped = await applyPendingPlanIfDue(c.env.DB, String(subId), new Date(lineStart * 1000).toISOString())
        // #246: tell the member the switch they scheduled has landed.
        if (flipped?.user_id) {
          try {
            await createNotification(c.env, flipped.user_id, 'plan_switched', {
              plan: flipped.plan, subscription_id: String(subId), source: 'stripe',
            })
          } catch (err) { console.warn('[webhook] plan_switched notify failed', err) }
        }
      }
    }
    await processPaidInvoiceForRepresentative(c.env, obj)
    // Dec 16: every paid invoice, renewals included, lands in the
    // customer history exactly once, keyed by invoice id (the same key
    // /billing/confirm uses). The webhook idempotency row has no user.
    if (subId && obj.id && Number(obj.amount_paid ?? 0) > 0) {
      const owner = await getSubscriptionByStripeId(c.env.DB, String(subId)).catch(() => null)
      if (owner?.user_id) {
        await recordBillingEvent(c.env.DB, {
          user_id: owner.user_id, type: 'invoice.paid', amount_cents: Number(obj.amount_paid),
          stripe_event_id: `history:stripe:${String(obj.id)}`,
          payload: JSON.stringify({ plan: owner.plan }),
        }).catch(() => {})
      }
    }
    // Phase 2: the same payment also lands in the unified period ledger.
    // Best-effort — the canonical writes above already succeeded.
    try {
      await recordStripePaidPeriod(c.env, obj, subId ? String(subId) : null)
    } catch (err) {
      console.warn('[webhook] unified period record failed', err)
    }
  } else if (event.type === 'checkout.session.completed') {
    // Checkout does not grant access by itself. Link the subscription, then trust Stripe's status.
    if (obj.mode && obj.mode !== 'subscription') return
    const subRaw = obj.subscription
    const subId = typeof subRaw === 'string' ? subRaw : subRaw?.id
    const custRaw = obj.customer
    const customerId = typeof custRaw === 'string' ? custRaw : custRaw?.id
    if (!subId || !customerId) return
    await attachStripeSubscriptionByCustomer(c.env.DB, String(customerId), String(subId))
    if (!isLive(c.env)) return
    const state = await getSubscriptionState(c.env, String(subId))
    await applyVerifiedSubscriptionState(
      c.env, String(subId), state.status, state.currentPeriodEnd, state.cancelAtPeriodEnd ? 1 : 0,
    )
    // p453 (audit 214): webhooks are unordered — invoice.paid may have
    // arrived BEFORE this session completed, when no local row carried
    // this subscription id yet, so its history + commission landing was
    // skipped and (the handler having succeeded) Stripe never retried.
    // Replay the subscription's latest paid invoice through the same
    // doorway now that the row is attached. Every step dedupes by
    // invoice id, so the normal order (invoice second) is a no-op.
    try {
      const latest = await getSubscriptionLatestInvoice(c.env, String(subId))
      if (latest && Number(latest.amount_paid ?? 0) > 0) {
        await processPaidInvoiceForRepresentative(c.env, latest)
        await recordStripePaidPeriod(c.env, latest, String(subId))
      }
    } catch (err) { console.warn('[webhook] checkout replay of first invoice failed', err) }
  } else if (event.type === 'account.updated') {
    const acctId = String(obj.id || '')
    // Phase 2: onboarding/status only. Must not transfer or pay out affiliate commissions.
    await syncRepresentativeConnectFromAccountUpdated(c.env, acctId)
  } else if (
    event.type === 'transfer.created'
    || event.type === 'transfer.updated'
    || event.type === 'transfer.reversed'
  ) {
    await syncAffiliatePayoutFromTransfer(c.env, obj)
  } else if (event.type === 'payment_intent.succeeded' && obj?.metadata?.type === 'job_payment') {
    // Job escrow retired — acknowledge but do not capture or release funds.
    console.info('[webhook] ignoring retired job_payment PI', obj.id)
  } else if (event.type === 'payment_intent.succeeded' && obj?.metadata?.type === 'chat_payment') {
    // Chat card charges retired — no-op (subscriptions unaffected).
    console.info('[webhook] ignoring retired chat_payment PI', obj.id)
  } else if (event.type === 'charge.dispute.created') {
    // Phase 2: freeze the disputed payment's commission while it is unpaid,
    // so it cannot release or pay out mid-dispute. The membership itself is
    // untouched (a dispute is not a cancellation).
    const piId = typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id
    const opened = await applyDisputeOpened(c.env, {
      disputeId: String(obj.id || ''),
      invoiceId: null,
      paymentIntentId: piId ? String(piId) : null,
    })
    if (!opened.linked && piId) {
      // Local resolution found nothing — fall back to Stripe's invoice lookup.
      let invoiceId: string | null = null
      try { invoiceId = await lookupInvoiceIdForPaymentIntent(c.env, piId) } catch { invoiceId = null }
      if (invoiceId) {
        await applyDisputeOpened(c.env, {
          disputeId: String(obj.id || ''),
          invoiceId,
          paymentIntentId: String(piId),
        })
      }
    }
  } else if (event.type === 'charge.dispute.closed') {
    // Won: the frozen commission resumes. Lost: reverse through the refund
    // path (unpaid rows cancel; a paid row is left intact, as with refunds).
    const piId = typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id
    const closed = await applyDisputeClosed(c.env, {
      disputeId: String(obj.id || ''),
      outcome: obj.status === 'lost' ? 'lost' : 'won',
      invoiceId: null,
      paymentIntentId: piId ? String(piId) : null,
    })
    if (!closed.linked && piId) {
      let invoiceId: string | null = null
      try { invoiceId = await lookupInvoiceIdForPaymentIntent(c.env, piId) } catch { invoiceId = null }
      if (invoiceId) {
        await applyDisputeClosed(c.env, {
          disputeId: String(obj.id || ''),
          outcome: obj.status === 'lost' ? 'lost' : 'won',
          invoiceId,
          paymentIntentId: String(piId),
        })
      }
    }
    // p453 (audit 220): a LOST dispute means the bank took the money
    // back. The member must not keep the paid period it paid for, and
    // history must not keep saying "Paid" with no trace of the loss.
    if (obj.status === 'lost' && piId) {
      try {
        const invId = await lookupInvoiceIdForPaymentIntent(c.env, String(piId)).catch(() => null)
        const period = invId
          ? await getPaymentPeriodByExternalPaymentId(c.env.DB, invId).catch(() => null)
          : null
        if (period?.user_id) {
          await recordBillingEvent(c.env.DB, {
            user_id: period.user_id, type: 'charge.dispute_refunded',
            amount_cents: Number(obj.amount ?? 0),
            stripe_event_id: `history:stripe:dispute:${String(obj.id || '')}`,
          }).catch(() => {})
          await createNotification(c.env, period.user_id, 'payment_refunded', {
            amount_cents: Number(obj.amount ?? 0), source: 'stripe', subscription_refund: true,
          }).catch(() => {})
          // Only the CURRENT period's loss ends the membership now; a
          // dispute over an older, already-superseded period is history
          // and commission only.
          if (period.external_subscription_id && period.period_end
            && String(period.period_end) >= new Date().toISOString()) {
            if (isLive(c.env)) {
              await cancelSubscriptionNow(c.env, String(period.external_subscription_id)).catch(() => {})
            }
            await setSubscriptionStatusByStripeId(
              c.env.DB, String(period.external_subscription_id), 'canceled', String(period.period_end),
            )
          }
        }
      } catch (err) { console.warn('[webhook] dispute-lost membership landing failed', err) }
    }
  } else if (event.type === 'charge.refunded' && chargeRefundReversesCommission(obj)) {
    const link = await resolveRefundCommissionLink(obj, (paymentIntentId) => (
      lookupInvoiceIdForPaymentIntent(c.env, paymentIntentId)
    ))
    // Charge.invoice (in_...) is enough. PaymentIntent is only required when the invoice is absent.
    if (chargeRefundReversesCommission(obj) && (link.invoiceId || link.paymentIntentId)) {
      await reverseCommissionForInvoice(c.env, link.invoiceId, link.paymentIntentId)
    }
    // p453 (audit 219): a refund is a customer money event, not only a
    // commission event. EVERY refund (partial included) lands in the
    // customer's history and tells the customer; a FULL refund also
    // ends the membership and stops the subscription renewing — before
    // this, a refunded member kept access and kept being charged.
    try {
      const period = link.invoiceId
        ? await getPaymentPeriodByExternalPaymentId(c.env.DB, link.invoiceId).catch(() => null)
        : null
      if (period?.user_id) {
        await recordBillingEvent(c.env.DB, {
          user_id: period.user_id, type: 'charge.refunded',
          amount_cents: Number(obj.amount_refunded ?? 0),
          stripe_event_id: `history:stripe:refund:${String(obj.id || '')}:${Number(obj.amount_refunded ?? 0)}`,
        }).catch(() => {})
        await createNotification(c.env, period.user_id, 'payment_refunded', {
          amount_cents: Number(obj.amount_refunded ?? 0), source: 'stripe', subscription_refund: true,
        }).catch(() => {})
        if (chargeRefundReversesCommission(obj) && period.external_subscription_id) {
          if (isLive(c.env)) {
            await cancelSubscriptionNow(c.env, String(period.external_subscription_id)).catch(() => {})
          }
          await setSubscriptionStatusByStripeId(
            c.env.DB, String(period.external_subscription_id), 'canceled', period.period_end ?? null,
          )
        }
      }
    } catch (err) { console.warn('[webhook] refund customer landing failed', err) }
    const piId = link.paymentIntentId
    const bookingId = piId ? await getBookingIdByPaymentIntent(c.env.DB, piId) : null
    if (bookingId) {
      const p = await c.env.DB.prepare('SELECT * FROM booking_payments WHERE booking_id = ?').bind(bookingId).first<any>()
      if (p && p.payout_status !== 'released') {
        await upsertBookingPayment(c.env.DB, {
          booking_id: bookingId, amount_cents: p.amount_cents, platform_fee_cents: p.platform_fee_cents,
          status: 'refunded', charge_status: 'refunded', payout_status: 'none',
          refunded_at: new Date().toISOString(),
        })
      }
    }
  } else if (event.type === 'charge.refunded') {
    // p453 (audit 219): a PARTIAL refund does not reverse a commission
    // or end the membership, but it is still the customer's money —
    // it lands in their history and tells them it happened.
    try {
      const link = await resolveRefundCommissionLink(obj, (paymentIntentId) => (
        lookupInvoiceIdForPaymentIntent(c.env, paymentIntentId)
      ))
      const period = link.invoiceId
        ? await getPaymentPeriodByExternalPaymentId(c.env.DB, link.invoiceId).catch(() => null)
        : null
      if (period?.user_id) {
        await recordBillingEvent(c.env.DB, {
          user_id: period.user_id, type: 'charge.refunded',
          amount_cents: Number(obj.amount_refunded ?? 0),
          stripe_event_id: `history:stripe:refund:${String(obj.id || '')}:${Number(obj.amount_refunded ?? 0)}`,
        }).catch(() => {})
        await createNotification(c.env, period.user_id, 'payment_refunded', {
          amount_cents: Number(obj.amount_refunded ?? 0), source: 'stripe', subscription_refund: true,
        }).catch(() => {})
      }
    } catch (err) { console.warn('[webhook] partial refund landing failed', err) }
  }
}
