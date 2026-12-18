// Stripe adapter. Live mode uses the REST API via fetch (no SDK — keeps the Worker light) plus
// HMAC webhook verification. Stub mode (no STRIPE_SECRET_KEY) simulates Checkout/Portal/Connect so
// the UI flows are fully clickable locally; webhooks are replaced by a dev "simulate" path.

import type { Env } from '../types'
import { getAppConfig, setAppConfig, deleteAppConfig } from '../db/queries'
import { log } from './log'
import { getPlanTrial, stripeSubscriptionTrialParams, type TrialOffer } from './siteSettings'
import { affiliateTransferIdempotencyKey, hasRealConnectAccount, safeBankLast4 } from './affiliatePayoutAccount'
import { invoiceIdFromInvoicePayments } from './representative'
import { fetchWithTimeout } from './fetchTimeout'

// p456 (audit 255): every Stripe call gets a hard deadline. A hung call
// used to hold the request (or the hourly payout cron) open until the
// platform gave up. This only sets a deadline — it never retries,
// because a timeout does not prove Stripe did nothing (money writes).
const STRIPE_TIMEOUT_MS = 15_000
const stripeFetch = (input: string, init?: RequestInit): Promise<Response> =>
  fetchWithTimeout(input, init, STRIPE_TIMEOUT_MS)

// Default (launch) pricing. The admin portal can override each plan's price at runtime
// (app_config `plan_price_<plan>`, cents) — always read prices via planPriceCents()/getPlanPricing().
export const PLANS = {
  pro_monthly: { price_cents: 999, interval: 'month', label: 'Pro plan', product: 'WorkinPros — Pro' },
  pro_annual: { price_cents: 9999, interval: 'year', label: 'Pro plan', product: 'WorkinPros — Pro' },
  // Plan key stays realtor_monthly for existing subscription rows; billing interval is yearly.
  realtor_monthly: { price_cents: 2499, interval: 'year', label: 'Realtor plan', product: 'WorkinPros — Realtor' },
  homeowner_plus: { price_cents: 999, interval: 'year', label: 'WorkinPros Plus', product: 'WorkinPros Plus' },
} as const
export type PlanKey = keyof typeof PLANS

export function isProductionEnv(env: Env): boolean {
  return (env.WORKER_ENV || '').toLowerCase() === 'production'
}

export function hasStripe(env: Env): boolean {
  return !!(env.STRIPE_SECRET_KEY || '').trim()
}

/**
 * Basil Invoice Payments list for one PaymentIntent.
 * An empty result means this payment is not an invoice commission. An HTTP failure
 * throws so the webhook retries instead of recording a permanent miss.
 */
export async function lookupInvoiceIdForPaymentIntent(env: Env, paymentIntentId: string): Promise<string | null> {
  const paymentIntent = String(paymentIntentId || '').trim()
  if (!isLive(env) || !/^pi_[A-Za-z0-9]+$/.test(paymentIntent)) return null
  const params = new URLSearchParams({
    'payment[type]': 'payment_intent',
    'payment[payment_intent]': paymentIntent,
    limit: '10',
  })
  const res = await stripeFetch(`https://api.stripe.com/v1/invoice_payments?${params}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  if (!res.ok) throw new Error(`invoice payment lookup failed (${res.status})`)
  const data = await res.json().catch(() => null)
  return invoiceIdFromInvoicePayments(data, paymentIntent)
}

/**
 * Live Stripe API calls are enabled when:
 * - Production: secret is sk_live_ (test keys are never treated as live in prod)
 * - Non-production: any STRIPE_SECRET_KEY (sk_test or sk_live) enables real Stripe calls
 *
 * Missing keys → stub mode (local/dev only). Production stub activation is blocked separately.
 */
export function isLive(env: Env): boolean {
  const sk = (env.STRIPE_SECRET_KEY || '').trim()
  if (!sk) return false
  if (isProductionEnv(env)) return sk.startsWith('sk_live_')
  return sk.startsWith('sk_test_') || sk.startsWith('sk_live_')
}

/** Clear error if production billing is misconfigured (test keys / missing keys). */
export function stripeProductionBlockReason(env: Env): string | null {
  if (!isProductionEnv(env)) return null
  const sk = (env.STRIPE_SECRET_KEY || '').trim()
  const pk = (env.STRIPE_PUBLISHABLE_KEY || '').trim()
  if (sk.startsWith('sk_test_') || pk.startsWith('pk_test_')) {
    return 'Production cannot use Stripe test keys. Set sk_live_ / pk_live_ via wrangler secrets and Admin → API keys.'
  }
  if (!sk.startsWith('sk_live_')) {
    return 'Production billing requires STRIPE_SECRET_KEY (sk_live_…). Stub billing is disabled in production.'
  }
  if (!pk.startsWith('pk_live_')) {
    return 'Production billing requires STRIPE_PUBLISHABLE_KEY (pk_live_…).'
  }
  return null
}

export function stripeMode(env: Env): 'live' | 'test' | 'stub' | 'misconfigured' {
  if (isProductionEnv(env)) {
    return stripeProductionBlockReason(env) ? 'misconfigured' : 'live'
  }
  const sk = (env.STRIPE_SECRET_KEY || '').trim()
  if (sk.startsWith('sk_live_')) return 'live'
  if (sk.startsWith('sk_test_')) return 'test'
  return 'stub'
}

/** Safe prefix for ops/health (never the full secret). */
export function stripeSecretKind(env: Env): 'live' | 'test' | 'missing' | 'other' {
  const sk = (env.STRIPE_SECRET_KEY || '').trim()
  if (!sk) return 'missing'
  if (sk.startsWith('sk_live_')) return 'live'
  if (sk.startsWith('sk_test_')) return 'test'
  return 'other'
}

/**
 * Verified webhooks may write financial state only when event.livemode matches
 * this Worker's Stripe secret. Production accepts livemode true with sk_live_.
 * Every other Worker accepts livemode false only with sk_test_. A missing or
 * non-boolean livemode is not a match. The request URL and Origin are not used.
 */
export function webhookEventLivemodeAllowed(env: Env, livemode: unknown): boolean {
  if (livemode !== true && livemode !== false) return false
  if (isProductionEnv(env)) return stripeSecretKind(env) === 'live' && livemode === true
  return stripeSecretKind(env) === 'test' && livemode === false
}

export function stripePublishableKind(env: Env): 'live' | 'test' | 'missing' | 'other' {
  const pk = (env.STRIPE_PUBLISHABLE_KEY || '').trim()
  if (!pk) return 'missing'
  if (pk.startsWith('pk_live_')) return 'live'
  if (pk.startsWith('pk_test_')) return 'test'
  return 'other'
}

/** Call Stripe with the configured secret and report whether the account is livemode. */
export async function probeStripeConnection(env: Env): Promise<{
  ok: boolean
  livemode: boolean | null
  secret_kind: ReturnType<typeof stripeSecretKind>
  publishable_kind: ReturnType<typeof stripePublishableKind>
  error?: string
}> {
  const secret_kind = stripeSecretKind(env)
  const publishable_kind = stripePublishableKind(env)
  const sk = (env.STRIPE_SECRET_KEY || '').trim()
  if (!sk) {
    return { ok: false, livemode: null, secret_kind, publishable_kind, error: 'STRIPE_SECRET_KEY missing' }
  }
  try {
    const res = await stripeFetch('https://api.stripe.com/v1/balance', {
      headers: { Authorization: `Bearer ${sk}` },
    })
    const body = await res.json().catch(() => ({})) as { livemode?: boolean; error?: { message?: string } }
    if (!res.ok) {
      return {
        ok: false,
        livemode: typeof body.livemode === 'boolean' ? body.livemode : null,
        secret_kind,
        publishable_kind,
        error: body?.error?.message || `Stripe HTTP ${res.status}`,
      }
    }
    return { ok: true, livemode: !!body.livemode, secret_kind, publishable_kind }
  } catch (e) {
    return {
      ok: false,
      livemode: null,
      secret_kind,
      publishable_kind,
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

export function planPriceKey(plan: PlanKey): string { return `plan_price_${plan}` }

// Effective price for a plan: the admin-set override when present, else the compiled default.
export async function planPriceCents(db: D1Database, plan: PlanKey): Promise<number> {
  const override = await getAppConfig(db, planPriceKey(plan))
  const n = override ? Number(override) : NaN
  return Number.isFinite(n) && n > 0 ? Math.round(n) : PLANS[plan].price_cents
}

// All plans with their effective (admin-overridable) prices — for /api/plans, billing config,
// summaries, and the admin MRR figure.
export async function getPlanPricing(
  db: D1Database,
): Promise<Record<PlanKey, {
  price_cents: number
  default_price_cents: number
  interval: string
  label: string
  trial_days: number
  trial_until: string | null
  trial_mode: TrialOffer['mode']
}>> {
  const out: any = {}
  for (const key of Object.keys(PLANS) as PlanKey[]) {
    const trial = await getPlanTrial(db, key)
    out[key] = {
      price_cents: await planPriceCents(db, key),
      default_price_cents: PLANS[key].price_cents,
      interval: PLANS[key].interval,
      label: PLANS[key].label,
      trial_days: trial.active ? trial.days : 0,
      trial_until: trial.until,
      trial_mode: trial.mode,
    }
  }
  return out
}

function envPriceId(env: Env, plan: PlanKey): string | undefined {
  // p453 (audit 249): pro_annual has no env price of its own — falling
  // through to the PLUS price sold the yearly plan at the wrong price
  // id. It mints/caches like every other plan instead.
  return plan === 'pro_monthly' ? env.STRIPE_PRICE_PRO
    : plan === 'realtor_monthly' ? env.STRIPE_PRICE_REALTOR
      : plan === 'homeowner_plus' ? env.STRIPE_PRICE_PLUS
        : undefined
}

async function stripeGetOk(env: Env, path: string): Promise<boolean> {
  const res = await stripeFetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  return res.ok
}

/** True when a Stripe Price matches our current amount + recurring interval for the plan. */
export async function stripePriceMatchesPlan(
  env: Env, db: D1Database, priceId: string, plan: PlanKey,
): Promise<boolean> {
  const res = await stripeFetch(`https://api.stripe.com/v1/prices/${priceId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  if (!res.ok) return false
  const body = await res.json().catch(() => ({})) as {
    unit_amount?: number
    currency?: string
    recurring?: { interval?: string } | null
    active?: boolean
  }
  if (body.active === false) return false
  const wantCents = await planPriceCents(db, plan)
  const wantInterval = PLANS[plan].interval
  // p453 (audit 249): currency is part of a price match — a same-amount
  // price in another currency is not this plan's price.
  return Number(body.unit_amount) === wantCents
    && String(body.recurring?.interval || '') === wantInterval
    && String(body.currency || 'usd') === 'usd'
}

/** Drop cached Price ids so the next checkout recreates them under the current Stripe account. */
export async function clearCachedStripePrices(db: D1Database): Promise<void> {
  for (const plan of Object.keys(PLANS) as PlanKey[]) {
    await deleteAppConfig(db, `stripe_price_${plan}`)
  }
}

async function mintPriceId(env: Env, db: D1Database, plan: PlanKey): Promise<string> {
  const p = PLANS[plan]
  const price = await stripeForm(env, 'prices', {
    currency: 'usd',
    unit_amount: String(await planPriceCents(db, plan)),
    'recurring[interval]': p.interval,
    'product_data[name]': p.product,
  })
  await setAppConfig(db, `stripe_price_${plan}`, price.id)
  return price.id
}

// Resolve a recurring Price id for a plan. An admin-set price override always wins (a fixed
// env price id can't reflect it — Stripe Prices are immutable); otherwise prefer an
// env-provided id, else a previously-created one cached in app_config, else create a
// Product + recurring Price on the fly and cache it — so only the Stripe keys are ever needed.
// Stale ids from a previous Stripe account are detected and replaced (common after key rotation).
export async function ensurePriceId(env: Env, db: D1Database, plan: PlanKey): Promise<string> {
  const hasOverride = !!(await getAppConfig(db, planPriceKey(plan)))
  const fromEnv = envPriceId(env, plan)
  if (!hasOverride && fromEnv) {
    if (await stripePriceMatchesPlan(env, db, fromEnv, plan)) return fromEnv
    console.warn('[stripe] env price id missing or wrong interval/amount; minting', plan, fromEnv)
  }
  const cacheKey = `stripe_price_${plan}`
  const cached = await getAppConfig(db, cacheKey)
  if (cached) {
    if (await stripePriceMatchesPlan(env, db, cached, plan)) return cached
    console.warn('[stripe] cached price id stale or wrong interval/amount; reminting', plan, cached)
    await deleteAppConfig(db, cacheKey)
  }
  return mintPriceId(env, db, plan)
}

// Admin changed a plan's price: store the override and drop the cached Stripe price id so the
// next checkout (and existing-subscription rollover) mints a Price at the new amount.
export async function setPlanPrice(db: D1Database, plan: PlanKey, cents: number): Promise<void> {
  await setAppConfig(db, planPriceKey(plan), String(Math.round(cents)))
  await deleteAppConfig(db, `stripe_price_${plan}`)
}

// Move an existing subscription onto a new Price of the SAME interval without prorating
// (the admin price rollover): the next cycle charges the new amount. NEVER use this for a
// monthly<->annual switch: Stripe resets the billing date when the interval changes, even
// with proration_behavior=none (p411) — deferred switches go through a schedule below.
export async function updateSubscriptionPrice(
  env: Env, subscriptionId: string, newPriceId: string, idempotencyKey?: string,
): Promise<void> {
  const res = await stripeFetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  const sub = await res.json() as any
  if (!res.ok) throw new Error(sub?.error?.message || 'Stripe request failed')
  const itemId = sub?.items?.data?.[0]?.id
  if (!itemId) throw new Error('Subscription has no item to reprice')
  await stripeForm(env, `subscriptions/${subscriptionId}`, {
    'items[0][id]': itemId,
    'items[0][price]': newPriceId,
    proration_behavior: 'none',
  }, { idempotencyKey })
}

// ---------------------------------------------------------------------------
// p411 (Dec 16): deferred plan switching through Stripe Subscription
// Schedules. The old path swapped the subscription Price immediately with
// proration_behavior=none; Stripe documents that changing the billing
// INTERVAL that way still resets the billing date, and the staging test
// proved it live: a paid month became a period ending a year out with no
// charge (~11 free months). A schedule keeps the current phase (price,
// dates, settings) exactly as paid and starts the new price only when that
// phase ends, so the current period is untouched, nothing is charged now,
// and the renewal invoice bills the new plan once. The schedule id is read
// back from the subscription itself (subscription.schedule) every time, so
// no DB column is needed and a lost response can never orphan our pointer.

function stripeIdOf(v: any): string | null {
  if (typeof v === 'string' && v) return v
  if (v && typeof v.id === 'string' && v.id) return v.id
  return null
}

async function stripeGetOrThrow(env: Env, path: string): Promise<any> {
  const res = await stripeFetch('https://api.stripe.com/v1/' + path, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  const data = await res.json().catch(() => null) as any
  if (!res.ok) throw new Error(data?.error?.message || 'Stripe request failed')
  return data
}

/** A plan-change refusal the route maps to 409, not a Stripe outage. */
function planChangeRefused(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

// Stripe unsets any phase parameter an update omits, so the current phase is
// echoed back with every setting it carries (metadata, trial, discounts,
// tax rates, payment method, collection), never just its price. The future
// phase inherits the same settings minus the trial, which belongs to the
// period already running.
function addSchedulePhase(
  params: Record<string, string>, index: number, phase: any,
  opts: { priceId: string; startDate?: number; endDate?: number; interval?: string; trial: boolean },
): void {
  const p = 'phases[' + index + ']'
  const item = phase?.items?.[0] ?? {}
  params[p + '[items][0][price]'] = opts.priceId
  params[p + '[items][0][quantity]'] = String(item.quantity ?? 1)
  for (const [k, v] of Object.entries(item.metadata ?? {})) {
    params[p + '[items][0][metadata][' + k + ']'] = String(v)
  }
  ;(item.tax_rates ?? []).forEach((r: any, i: number) => {
    const id = stripeIdOf(r)
    if (id) params[p + '[items][0][tax_rates][' + i + ']'] = id
  })
  if (opts.startDate) params[p + '[start_date]'] = String(opts.startDate)
  if (opts.endDate) params[p + '[end_date]'] = String(opts.endDate)
  if (opts.interval) {
    params[p + '[duration][interval]'] = opts.interval
    params[p + '[duration][interval_count]'] = '1'
  }
  for (const [k, v] of Object.entries(phase?.metadata ?? {})) {
    params[p + '[metadata][' + k + ']'] = String(v)
  }
  if (opts.trial && phase?.trial_end) params[p + '[trial_end]'] = String(phase.trial_end)
  if (phase?.collection_method) params[p + '[collection_method]'] = String(phase.collection_method)
  if (phase?.currency) params[p + '[currency]'] = String(phase.currency)
  if (phase?.description) params[p + '[description]'] = String(phase.description)
  const defaultPm = stripeIdOf(phase?.default_payment_method)
  if (defaultPm) params[p + '[default_payment_method]'] = defaultPm
  if (typeof phase?.automatic_tax?.enabled === 'boolean') {
    params[p + '[automatic_tax][enabled]'] = String(phase.automatic_tax.enabled)
  }
  ;(phase?.default_tax_rates ?? []).forEach((r: any, i: number) => {
    const id = stripeIdOf(r)
    if (id) params[p + '[default_tax_rates][' + i + ']'] = id
  })
  const discounts = Array.isArray(phase?.discounts) && phase.discounts.length
    ? phase.discounts
    : (stripeIdOf(phase?.coupon) ? [{ coupon: stripeIdOf(phase.coupon) }] : [])
  discounts.forEach((d: any, i: number) => {
    const coupon = stripeIdOf(d?.coupon)
    const promo = stripeIdOf(d?.promotion_code)
    if (coupon) params[p + '[discounts][' + i + '][coupon]'] = coupon
    else if (promo) params[p + '[discounts][' + i + '][promotion_code]'] = promo
  })
}

/**
 * Schedule `newPriceId` to start at the end of the period already paid for.
 * Never touches the subscription's items, so Stripe cannot reset or extend
 * the current period and no invoice is created now. An existing schedule
 * (an earlier pending switch, or the schedule that delivered the current
 * period) is rewritten to current phase + this switch, which also makes a
 * retry after a lost response converge on the same state. A schedule this
 * call created is released again if anything after it fails, so a failed
 * switch leaves the subscription exactly as it was. The final phase runs
 * one interval of the new plan with end_behavior=release: Stripe then
 * leaves the subscription billing the new price on its own.
 */
export async function scheduleSubscriptionPriceChange(
  env: Env, subscriptionId: string, newPriceId: string, newInterval: string,
): Promise<{ scheduleId: string; effectiveAt: string }> {
  const sub = await stripeGetOrThrow(env, 'subscriptions/' + subscriptionId)
  if (sub.cancel_at_period_end) {
    throw planChangeRefused('cancel_at_period_end',
      'Your subscription is set to cancel at the end of this period. Restart it before switching plans.')
  }
  if (sub.status !== 'active' && sub.status !== 'trialing') {
    throw planChangeRefused('not_active', 'You need an active subscription before you can switch plans.')
  }
  const periodEnd = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end
  let schedule: any
  let createdHere = false
  const existingId = stripeIdOf(sub.schedule)
  if (existingId) {
    schedule = await stripeGetOrThrow(env, 'subscription_schedules/' + existingId)
  } else {
    // One phase matching the current billing period and configuration;
    // Stripe creates no proration invoice items for this migration.
    schedule = await stripeForm(env, 'subscription_schedules', { from_subscription: subscriptionId })
    createdHere = true
  }
  try {
    if (schedule.status !== 'active' && schedule.status !== 'not_started') {
      throw new Error('Stripe subscription schedule is ' + String(schedule.status || 'missing') + '; nothing was changed.')
    }
    const phases: any[] = Array.isArray(schedule.phases) ? schedule.phases : []
    const now = Math.floor(Date.now() / 1000)
    const current = phases.find((ph) => schedule.current_phase
        && ph.start_date === schedule.current_phase.start_date
        && ph.end_date === schedule.current_phase.end_date)
      ?? phases.find((ph) => ph.start_date <= now && now < ph.end_date)
    if (!current || !current.end_date || current.end_date <= now) {
      throw new Error('Stripe has no current billing phase to switch from; nothing was changed.')
    }
    if ((current.items ?? []).length !== 1) {
      throw new Error('This subscription does not have exactly one plan item; nothing was changed.')
    }
    // Money guard: the switch must land at the end of the period Stripe
    // says is paid for, never at some other phase boundary.
    if (periodEnd && Number(current.end_date) !== Number(periodEnd)) {
      throw new Error('The Stripe schedule does not match the paid period; nothing was changed.')
    }
    const currentPrice = stripeIdOf(current.items[0].price)
    if (!currentPrice) throw new Error('The current Stripe price could not be read; nothing was changed.')
    const params: Record<string, string> = {
      end_behavior: 'release',
      // Top-level: the current phase is echoed unchanged, and even a
      // settings difference must not create a charge today. The future
      // phase keeps Stripe's default, so its renewal invoice bills normally.
      proration_behavior: 'none',
    }
    addSchedulePhase(params, 0, current, {
      priceId: currentPrice, startDate: current.start_date, endDate: current.end_date, trial: true,
    })
    addSchedulePhase(params, 1, current, { priceId: newPriceId, interval: newInterval, trial: false })
    const updated = await stripeForm(env, 'subscription_schedules/' + schedule.id, params)
    return {
      scheduleId: String(updated?.id || schedule.id),
      effectiveAt: new Date(Number(current.end_date) * 1000).toISOString(),
    }
  } catch (e) {
    if (createdHere && schedule?.id) {
      // Roll the mirroring schedule back off; best-effort, because the
      // original failure is the one the caller must hear about. A schedule
      // left behind here only mirrors the current period and a retry
      // rewrites it.
      try { await stripeForm(env, 'subscription_schedules/' + schedule.id + '/release', {}) } catch { /* retry rewrites it */ }
    }
    throw e
  }
}

/**
 * Remove any schedule from a subscription, leaving it billing its current
 * price (Stripe release: remaining phases never take effect, the
 * subscription itself is not canceled). No schedule is already the wanted
 * state, so cancelling a switch twice, or after Stripe released it, works.
 */
export async function releaseSubscriptionSchedule(env: Env, subscriptionId: string): Promise<boolean> {
  const sub = await stripeGetOrThrow(env, 'subscriptions/' + subscriptionId)
  const scheduleId = stripeIdOf(sub.schedule)
  if (!scheduleId) return false
  await stripeForm(env, 'subscription_schedules/' + scheduleId + '/release', {})
  return true
}

// Reuse or create the Stripe Customer for a user; caches the id on the subscription row via the caller.
/** One customer read that separates "gone" from "unknown": 404 is the
 *  only answer that may mint a replacement customer. */
async function stripeCustomerState(env: Env, customerId: string): Promise<'exists' | 'missing' | 'unknown'> {
  try {
    const res = await stripeFetch(`https://api.stripe.com/v1/customers/${customerId}`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    })
    if (res.ok) return 'exists'
    if (res.status === 404) return 'missing'
    return 'unknown'
  } catch { return 'unknown' }
}

export async function ensureCustomer(env: Env, opts: { email: string; name?: string; customerId?: string }): Promise<string> {
  // Ignore stub ids and ids that belong to a previous Stripe account after key rotation.
  if (opts.customerId && !opts.customerId.startsWith('cus_stub')) {
    const state = await stripeCustomerState(env, opts.customerId)
    if (state === 'exists') return opts.customerId
    // p453 (audit 231): a transient Stripe failure is NOT "customer
    // gone". Minting a new customer here stranded the person's cards
    // and invoice history on the old one — fail closed instead.
    if (state === 'unknown') {
      throw new Error('We could not verify your billing account with Stripe. Nothing was charged — try again in a moment.')
    }
    console.warn('[stripe] customer id missing on current account; creating new', opts.customerId)
  }
  const cust = await stripeForm(env, 'customers', { email: opts.email, ...(opts.name ? { name: opts.name } : {}) })
  return cust.id
}

/** p453 (audit 244): delete a Stripe customer (and with it, Stripe's
 *  copies of their saved cards) when the account itself is deleted. */
export async function deleteStripeCustomer(env: Env, customerId: string): Promise<void> {
  const res = await stripeFetch(`https://api.stripe.com/v1/customers/${customerId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  if (!res.ok && res.status !== 404) throw new Error('Stripe customer delete failed')
}

// Create a subscription in `default_incomplete` state and return the client secret of
// its first invoice's PaymentIntent (or SetupIntent when a free trial is active), so the
// frontend can confirm the card with Elements.
export async function createSubscriptionForElements(
  env: Env, opts: { customerId: string; priceId: string; trialDays?: number; trial?: TrialOffer; idempotencyKey?: string },
): Promise<{ subscriptionId: string; clientSecret: string; status: string; payment_kind: 'payment' | 'setup' }> {
  const body: Record<string, string> = {
    customer: opts.customerId,
    'items[0][price]': opts.priceId,
    payment_behavior: 'default_incomplete',
    'payment_settings[save_default_payment_method]': 'on_subscription',
    // Older API versions expose the PaymentIntent on the invoice; newer ones use confirmation_secret.
    'expand[0]': 'latest_invoice.payment_intent',
    'expand[1]': 'latest_invoice.confirmation_secret',
    'expand[2]': 'pending_setup_intent',
  }
  Object.assign(body, stripeSubscriptionTrialParams(opts.trial ?? {
    mode: (opts.trialDays || 0) > 0 ? 'days' : 'off',
    days: opts.trialDays || 0,
    until: null,
    endUnix: null,
    active: (opts.trialDays || 0) > 0,
  }))
  const sub = await stripeForm(env, 'subscriptions', body, { idempotencyKey: opts.idempotencyKey })
  const inv = sub?.latest_invoice
  const piSecret = inv?.payment_intent?.client_secret
    ?? inv?.confirmation_secret?.client_secret
    ?? ''
  const setupSecret = typeof sub?.pending_setup_intent === 'object'
    ? (sub.pending_setup_intent?.client_secret || '')
    : ''
  const clientSecret = piSecret || setupSecret || ''
  return {
    subscriptionId: sub.id,
    clientSecret,
    status: sub.status,
    payment_kind: piSecret ? 'payment' : 'setup',
  }
}

// Newer Stripe API versions moved current_period_end off the subscription onto its items.
export function subPeriodEnd(sub: any): string | null {
  const ts = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end
  return ts ? new Date(ts * 1000).toISOString() : null
}

// Fetch a subscription's current state (status + period end) after the client confirms payment.
export async function getSubscriptionState(
  env: Env, subscriptionId: string,
): Promise<{
  status: string
  currentPeriodEnd: string | null
  customerId: string | null
  cancelAtPeriodEnd: boolean
  clientSecret: string | null
  latestInvoiceId: string | null
  latestInvoiceAmountPaid: number | null
}> {
  const res = await stripeFetch(
    `https://api.stripe.com/v1/subscriptions/${subscriptionId}` +
      `?expand[]=latest_invoice.payment_intent&expand[]=latest_invoice.confirmation_secret`,
    { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } },
  )
  const sub = await res.json() as any
  if (!res.ok) throw new Error(sub?.error?.message || 'Stripe request failed')
  const inv = sub?.latest_invoice
  const clientSecret = inv?.payment_intent?.client_secret
    ?? inv?.confirmation_secret?.client_secret
    ?? null
  return {
    status: sub.status,
    currentPeriodEnd: subPeriodEnd(sub),
    customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer?.id ?? null,
    cancelAtPeriodEnd: !!sub.cancel_at_period_end,
    clientSecret,
    latestInvoiceId: typeof inv?.id === 'string' ? inv.id : null,
    latestInvoiceAmountPaid: typeof inv?.amount_paid === 'number' ? inv.amount_paid : null,
  }
}

/** p453 (audit 214): the full latest invoice of a subscription, or null.
 *  The checkout-completed webhook uses it to replay a first payment whose
 *  invoice.paid event arrived before the subscription was attached. */
export async function getSubscriptionLatestInvoice(env: Env, subscriptionId: string): Promise<any | null> {
  const subRes = await stripeFetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  if (!subRes.ok) return null
  const sub = await subRes.json().catch(() => null) as any
  const invoiceId = typeof sub?.latest_invoice === 'string'
    ? sub.latest_invoice : sub?.latest_invoice?.id ?? null
  if (!invoiceId) return null
  const invRes = await stripeFetch(`https://api.stripe.com/v1/invoices/${invoiceId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  if (!invRes.ok) return null
  return invRes.json().catch(() => null)
}

async function stripeForm(
  env: Env, path: string, params: Record<string, string>, opts?: { idempotencyKey?: string },
): Promise<any> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  }
  if (opts?.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey
  const res = await stripeFetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(params).toString(),
  })
  const data = await res.json()
  if (!res.ok) throw new Error((data as any)?.error?.message || 'Stripe request failed')
  return data
}

// Create (or reuse) a Checkout Session for a subscription. Returns a redirect URL.
// Callers resolve the Price id via ensurePriceId() so admin price overrides apply here too.
export async function createCheckout(
  env: Env, opts: {
    plan: PlanKey; priceId?: string; email: string; customerId?: string;
    successUrl: string; cancelUrl: string; trial?: TrialOffer;
    metadata?: Record<string, string>;
    idempotencyKey?: string;
  },
): Promise<{ url: string; live: boolean; sessionId: string | null }> {
  if (!isLive(env)) {
    // Stub: bounce back to success with markers so the UI can confirm + a dev endpoint activates.
    return { url: `${opts.successUrl}${opts.successUrl.includes('?') ? '&' : '?'}stub=1&plan=${opts.plan}`, live: false, sessionId: null }
  }
  const price = opts.priceId ?? envPriceId(env, opts.plan)
  if (!price) throw new Error(`Missing Stripe price id for ${opts.plan}`)
  const params: Record<string, string> = {
    mode: 'subscription',
    'line_items[0][price]': price,
    'line_items[0][quantity]': '1',
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    customer_email: opts.email,
    ...stripeSubscriptionTrialParams(opts.trial ?? {
      mode: 'off', days: 0, until: null, endUnix: null, active: false,
    }, true),
  }
  if (opts.customerId) { delete params.customer_email; params.customer = opts.customerId }
  if (opts.metadata) {
    for (const [k, v] of Object.entries(opts.metadata)) {
      params[`metadata[${k}]`] = v
      params[`subscription_data[metadata][${k}]`] = v
    }
  }
  const session = await stripeForm(env, 'checkout/sessions', params, { idempotencyKey: opts.idempotencyKey })
  return { url: session.url, live: true, sessionId: session.id ?? null }
}

// Create a SetupIntent so the embedded card form can save/replace a payment method.
export async function createSetupIntent(env: Env, customerId: string): Promise<{ clientSecret: string }> {
  const si = await stripeForm(env, 'setup_intents', { customer: customerId, 'payment_method_types[0]': 'card' })
  return { clientSecret: si.client_secret }
}

// Make a saved payment method the default for the customer (and their subscription).
export async function setDefaultPaymentMethod(
  env: Env, customerId: string, paymentMethod: string, subscriptionId?: string,
): Promise<void> {
  await stripeForm(env, `customers/${customerId}`, { 'invoice_settings[default_payment_method]': paymentMethod })
  if (subscriptionId) await stripeForm(env, `subscriptions/${subscriptionId}`, { default_payment_method: paymentMethod })
}

// Cards on file for a customer, with the default flagged. The default is the customer's
// invoice default; if unset, fall back to the subscription's default payment method.
export interface CardOnFile {
  id: string; brand: string; last4: string; exp_month: number; exp_year: number; default: boolean
}
export async function listPaymentMethods(
  env: Env, customerId: string, subscriptionDefaultPm?: string | null,
): Promise<CardOnFile[]> {
  const [pmRes, custRes] = await Promise.all([
    stripeFetch(`https://api.stripe.com/v1/payment_methods?customer=${customerId}&type=card&limit=10`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    }),
    stripeFetch(`https://api.stripe.com/v1/customers/${customerId}`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    }),
  ])
  const pms = await pmRes.json() as any
  const cust = await custRes.json() as any
  if (!pmRes.ok) throw new Error(pms?.error?.message || 'Stripe request failed')
  const defaultPm = (custRes.ok && cust?.invoice_settings?.default_payment_method) || subscriptionDefaultPm || null
  return ((pms?.data ?? []) as any[]).map((pm) => ({
    id: pm.id,
    brand: pm.card?.brand ?? 'card',
    last4: pm.card?.last4 ?? '····',
    exp_month: pm.card?.exp_month ?? 0,
    exp_year: pm.card?.exp_year ?? 0,
    default: pm.id === defaultPm,
  }))
}

// The payment method a subscription actually charges (used as the default fallback).
export async function getSubscriptionDefaultPm(env: Env, subscriptionId: string): Promise<string | null> {
  const res = await stripeFetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  const sub = await res.json() as any
  if (!res.ok) return null
  return typeof sub.default_payment_method === 'string' ? sub.default_payment_method : sub.default_payment_method?.id ?? null
}

// Detach a card from its customer. Caller verifies the card belongs to the caller's customer.
export async function detachPaymentMethod(env: Env, paymentMethodId: string): Promise<void> {
  await stripeForm(env, `payment_methods/${paymentMethodId}/detach`, {})
}

// Which customer a payment method is attached to (for the ownership check before detaching).
export async function getPaymentMethodCustomer(env: Env, paymentMethodId: string): Promise<string | null> {
  const res = await stripeFetch(`https://api.stripe.com/v1/payment_methods/${paymentMethodId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  const pm = await res.json() as any
  if (!res.ok) return null
  return typeof pm.customer === 'string' ? pm.customer : pm.customer?.id ?? null
}

export interface SignupCheckoutResult {
  sessionStatus: string | null
  paymentStatus: string | null
  subscriptionId: string | null
  customerId: string | null
  subscriptionStatus: string | null
  priceId: string | null
  currentPeriodEnd: string | null
  latestInvoice: any | null
  metadata: Record<string, string>
}

/**
 * Read back a Checkout session created for a held (pre-account) signup, with its
 * subscription and latest invoice, so /auth/complete-signup can verify the
 * payment belongs to that signup before any account exists.
 */
export async function getSignupCheckoutResult(
  env: Env, sessionId: string,
): Promise<SignupCheckoutResult | null> {
  const res = await stripeFetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  if (!res.ok) return null
  const session = await res.json() as any
  const out: SignupCheckoutResult = {
    sessionStatus: session?.status ?? null,
    paymentStatus: session?.payment_status ?? null,
    subscriptionId: typeof session?.subscription === 'string'
      ? session.subscription : session?.subscription?.id ?? null,
    customerId: typeof session?.customer === 'string'
      ? session.customer : session?.customer?.id ?? null,
    subscriptionStatus: null, priceId: null, currentPeriodEnd: null,
    latestInvoice: null, metadata: session?.metadata ?? {},
  }
  if (!out.subscriptionId) return out
  const subRes = await stripeFetch(`https://api.stripe.com/v1/subscriptions/${out.subscriptionId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  })
  if (!subRes.ok) return out
  const sub = await subRes.json() as any
  out.subscriptionStatus = sub?.status ?? null
  out.priceId = sub?.items?.data?.[0]?.price?.id ?? null
  out.currentPeriodEnd = subPeriodEnd(sub)
  const invoiceId = typeof sub?.latest_invoice === 'string'
    ? sub.latest_invoice : sub?.latest_invoice?.id ?? null
  if (invoiceId) {
    const invRes = await stripeFetch(`https://api.stripe.com/v1/invoices/${invoiceId}`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    })
    if (invRes.ok) out.latestInvoice = await invRes.json()
  }
  return out
}

/** p453 (audit 217): expire an open Checkout session so it can never
 *  be paid after the signup moved on. Returns the session's payment
 *  state: 'paid' means the money already moved (do not sell another
 *  checkout); anything else means the session is dead or unreachable
 *  and the caller decides. Never throws. */
export async function expireCheckoutSession(
  env: Env, sessionId: string,
): Promise<{ expired: boolean; paymentStatus: string | null }> {
  try {
    const res = await stripeFetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}/expire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    })
    const body = await res.json().catch(() => null) as any
    if (!res.ok) {
      // An already-complete session cannot be expired — read it back:
      // 'paid' is the one answer that must stop a replacement checkout.
      const get = await stripeFetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
        headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
      })
      const s = await get.json().catch(() => null) as any
      return { expired: false, paymentStatus: typeof s?.payment_status === 'string' ? s.payment_status : null }
    }
    return { expired: true, paymentStatus: typeof body?.payment_status === 'string' ? body.payment_status : null }
  } catch {
    return { expired: false, paymentStatus: null }
  }
}

export async function createPortal(env: Env, customerId: string, returnUrl: string): Promise<string> {
  if (!isLive(env)) return `${returnUrl}${returnUrl.includes('?') ? '&' : '?'}stub_portal=1`
  const session = await stripeForm(env, 'billing_portal/sessions', { customer: customerId, return_url: returnUrl })
  return session.url
}

// Create one US Express account that can receive platform transfers.
// The platform is approved for transfers without card_payments, under the full
// service agreement. Do not request card_payments or the recipient agreement.
export async function createRecipientAccount(env: Env, email: string): Promise<string> {
  const acct = await stripeConnectForm(env, 'accounts', {
    type: 'express',
    country: 'US',
    email,
    'capabilities[transfers][requested]': 'true',
  })
  return acct.id
}

export async function createConnectOnboarding(
  env: Env, opts: { accountId?: string; email: string; refreshUrl: string; returnUrl: string },
): Promise<{ url: string; accountId: string }> {
  // Connect works with sk_test too — only a missing key falls back to the stub redirect.
  // Job Connect onboarding routes return 410; these helpers remain for legacy tooling.
  if (!hasStripe(env)) {
    return { url: `${opts.returnUrl}${opts.returnUrl.includes('?') ? '&' : '?'}stub_connect=1`, accountId: 'acct_stub' }
  }
  // A pro who clicked Connect while Stripe was unconfigured carries the stub id —
  // swap it for a real Express account now that a key exists.
  let accountId = opts.accountId === 'acct_stub' ? undefined : opts.accountId
  if (!accountId) accountId = await createRecipientAccount(env, opts.email)
  // A new or unfinished Express account uses hosted onboarding. A finished
  // Express account cannot use account_update (that link type is for accounts
  // without a Stripe-hosted Dashboard). Management is a login link for this
  // same account, which opens the Express Dashboard.
  if (opts.accountId && opts.accountId !== 'acct_stub') {
    const info = await inspectConnectPayoutAccount(env, accountId!)
    if (info.fetched && info.onboarded) {
      const login = await stripeConnectForm(env, `accounts/${accountId}/login_links`, {})
      if (!login?.url) throw new Error('Stripe request failed')
      return { url: String(login.url), accountId: accountId! }
    }
  }
  const link = await stripeConnectForm(env, 'account_links', {
    account: accountId!,
    refresh_url: opts.refreshUrl,
    return_url: opts.returnUrl,
    type: 'account_onboarding',
  })
  return { url: link.url, accountId: accountId! }
}

// Account Session for Stripe's EMBEDDED onboarding component — the same identity + payout
// (bank/debit card) collection as the hosted link, but rendered inside our page by
// connect.js. Throws when Account Sessions can't serve this account (e.g. v2 recipient
// support not enabled on the platform yet) — callers fall back to the hosted link.
export async function createConnectAccountSession(env: Env, accountId: string): Promise<string> {
  const res = await stripeForm(env, 'account_sessions', {
    account: accountId,
    'components[account_onboarding][enabled]': 'true',
  })
  return res.client_secret
}

// Read-only v2 inspect still uses this preview version. Onboarding create/link is v1 Express.
const STRIPE_V2_VERSION = '2025-09-30.preview'

/** Safe fields only — never logs secrets, headers, bodies, or account/email identifiers. */
function stripeConnectErrorFields(data: unknown): { type: string | null; code: string | null; message: string | null } {
  const rec = (data && typeof data === 'object') ? data as Record<string, unknown> : null
  const err = (rec?.error && typeof rec.error === 'object') ? rec.error as Record<string, unknown> : rec
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    type: str(err?.type),
    code: str(err?.code),
    message: str(err?.message) || str(err?.detail) || str(err?.title),
  }
}

async function stripeConnectForm(
  env: Env, path: string, params: Record<string, string>,
): Promise<any> {
  const operation = `v1/${path}`
  let res: Response
  try {
    res = await stripeFetch(`https://api.stripe.com/v1/${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(params).toString(),
    })
  } catch {
    log.error('affiliate-connect.stripe_request_failed', {
      operation,
      status: 0,
      type: 'network',
      code: null,
      message: 'fetch_failed',
    })
    throw new Error('Stripe request failed')
  }
  let data: unknown = null
  try { data = await res.json() } catch { data = null }
  if (!res.ok) {
    const fields = stripeConnectErrorFields(data)
    log.error('affiliate-connect.stripe_request_failed', {
      operation,
      status: res.status,
      type: fields.type,
      code: fields.code,
      message: fields.message,
    })
    throw new Error(fields.message || 'Stripe request failed')
  }
  return data
}

export type ConnectPayoutInspection = {
  accountId: string
  /** False when Stripe could not be reached; callers must not treat this as "not onboarded". */
  fetched: boolean
  onboarded: boolean
  payoutsEnabled: boolean
  detailsSubmitted: boolean
  bankLast4: string | null
}

function last4FromUnknown(value: unknown): string | null {
  if (!value || typeof value !== 'object') return safeBankLast4(value)
  const rec = value as Record<string, unknown>
  return safeBankLast4(
    rec.last4
    || (rec.bank_account && typeof rec.bank_account === 'object' ? (rec.bank_account as any).last4 : null)
    || (rec.card && typeof rec.card === 'object' ? (rec.card as any).last4 : null),
  )
}

function last4FromList(rows: unknown): string | null {
  if (!Array.isArray(rows)) return null
  for (const row of rows) {
    const last4 = last4FromUnknown(row)
    if (last4) return last4
  }
  return null
}

async function stripeGetJson(env: Env, url: string, headers: Record<string, string> = {}): Promise<any | null> {
  try {
    const res = await stripeFetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        ...headers,
      },
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** Transfers-only Express: ready to receive payouts without card_payments. */
function expressTransfersReady(account: any): boolean {
  const transfersActive = account?.capabilities?.transfers === 'active'
  const payoutsEnabled = account?.payouts_enabled === true
  const detailsSubmitted = account?.details_submitted === true
  const disabled = account?.requirements?.disabled_reason
  const pastDue = account?.requirements?.past_due
  const restricted = typeof disabled === 'string' && disabled.length > 0
  const overdue = Array.isArray(pastDue) && pastDue.length > 0
  return transfersActive && payoutsEnabled && detailsSubmitted && !restricted && !overdue
}

/**
 * Read-only Connect payout eligibility + safe last4.
 * Never creates Transfers or Payouts.
 */
export async function inspectConnectPayoutAccount(env: Env, accountId: string): Promise<ConnectPayoutInspection> {
  const empty: ConnectPayoutInspection = {
    accountId,
    fetched: false,
    onboarded: false,
    payoutsEnabled: false,
    detailsSubmitted: false,
    bankLast4: null,
  }
  if (!accountId || accountId === 'acct_stub' || !hasStripe(env)) return empty

  const v2Headers = { 'Stripe-Version': STRIPE_V2_VERSION }
  const v2 = await stripeGetJson(
    env,
    `https://api.stripe.com/v2/core/accounts/${encodeURIComponent(accountId)}?include=configuration.recipient&include=requirements`,
    v2Headers,
  ) || await stripeGetJson(
    env,
    `https://api.stripe.com/v2/core/accounts/${encodeURIComponent(accountId)}?include=configuration.recipient`,
    v2Headers,
  )
  const v2Cap = v2?.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers
  let onboarded = false
  let payoutsEnabled = false
  let detailsSubmitted = false
  let bankLast4 = last4FromUnknown(v2?.configuration?.recipient?.default_outbound_destination)

  const v1 = await stripeGetJson(env, `https://api.stripe.com/v1/accounts/${encodeURIComponent(accountId)}`)
  if (!v2 && !v1) return empty
  const express = v1?.type === 'express'
  if (express) {
    // Transfers-only Express accounts never enable charges. A v2 recipient
    // capability must not skip this check or mark the account unfinished.
    onboarded = expressTransfersReady(v1)
  } else if (v2Cap) {
    onboarded = v2Cap.status === 'active'
  } else if (v1) {
    onboarded = expressTransfersReady(v1)
  }
  if (v1) {
    payoutsEnabled = v1.payouts_enabled === true || onboarded
    detailsSubmitted = v1.details_submitted === true || onboarded
    bankLast4 = bankLast4
      || last4FromList(v1.external_accounts?.data)
      || last4FromUnknown(v1.external_account)
  } else {
    payoutsEnabled = onboarded
    detailsSubmitted = onboarded
  }

  if (!bankLast4) {
    const ext = await stripeGetJson(
      env,
      `https://api.stripe.com/v1/accounts/${encodeURIComponent(accountId)}/external_accounts?object=bank_account&limit=1`,
    )
    bankLast4 = last4FromList(ext?.data)
  }
  if (!bankLast4) {
    const methods = await stripeGetJson(
      env,
      'https://api.stripe.com/v2/money_management/payout_methods',
      { 'Stripe-Version': STRIPE_V2_VERSION, 'Stripe-Context': accountId },
    )
    bankLast4 = last4FromList(methods?.data)
  }

  return {
    accountId,
    fetched: true,
    onboarded,
    payoutsEnabled: payoutsEnabled || onboarded,
    detailsSubmitted,
    bankLast4: safeBankLast4(bankLast4),
  }
}

// Is this Connect account ready to receive payouts? Transfers-only Express
// accounts are ready when transfers is active and payouts are enabled.
// charges_enabled is not required. Older v2 recipient accounts stay on the
// stripe_transfers capability check.
export async function connectAccountOnboarded(env: Env, accountId: string): Promise<boolean> {
  const info = await inspectConnectPayoutAccount(env, accountId)
  return info.onboarded
}

/** @deprecated Job Connect transfers retired — always returns null. */
export async function transferToConnectAccount(
  _env: Env, _opts: { destinationAccountId: string; amountCents: number; bookingId?: string; chatPaymentId?: string },
): Promise<{ transferId: string } | null> {
  return null
}

/** Platform → representative Connect transfer for a referral commission. Idempotent per invoice.
 * Phase 1 wallet does not call this for new commissions (30-day hold). Kept for later payout phases
 * and for reversing historical transfers. */
export async function transferRepresentativeCommission(
  env: Env,
  opts: { destinationAccountId: string; amountCents: number; invoiceId: string; representativeId: string; providerId: string },
): Promise<{ transferId: string } | null> {
  if (opts.amountCents <= 0) return null
  if (!isLive(env)) {
    return { transferId: `tr_stub_${opts.invoiceId}` }
  }
  const transfer = await stripeForm(env, 'transfers', {
    amount: String(opts.amountCents),
    currency: 'usd',
    destination: opts.destinationAccountId,
    transfer_group: opts.invoiceId,
    'metadata[invoice_id]': opts.invoiceId,
    'metadata[representative_id]': opts.representativeId,
    'metadata[service_provider_id]': opts.providerId,
    'metadata[kind]': 'representative_commission',
  }, { idempotencyKey: `rep-comm-${opts.invoiceId}` })
  return { transferId: String(transfer.id) }
}

export type AffiliateTransferResult =
  | { ok: true; transferId: string; confirmed: boolean }
  | { ok: false; outcome: 'declined' | 'unknown' }

/**
 * Classify a failed Stripe Transfer HTTP response.
 *
 * declined: Stripe clearly rejected the request and did not create a Transfer
 * (invalid amount, destination, or parameters). Safe to restore available funds.
 *
 * unknown: Stripe may already have created the Transfer, or the outcome is
 * ambiguous. Includes 409 idempotency conflicts, 429, 5xx, timeouts, and
 * idempotency-key mismatches. Must keep the payout/commissions processing.
 */
export function classifyAffiliateTransferFailure(
  status: number,
  body: unknown,
): 'declined' | 'unknown' {
  if (!Number.isFinite(status) || status < 400) return 'unknown'
  if (status === 408 || status === 409 || status === 429 || status >= 500) return 'unknown'
  if (body == null) return 'unknown'
  const err = (body && typeof body === 'object') ? (body as { error?: Record<string, unknown> }).error : null
  const type = String(err?.type || '')
  const code = String(err?.code || '')
  const message = String(err?.message || '')
  if (/idempotenc/i.test(`${type} ${code} ${message}`)) return 'unknown'
  if (status >= 400 && status < 500) return 'declined'
  return 'unknown'
}

/**
 * Phase 3: one Transfer of the server-computed available balance to the affiliate's
 * Connect account. No stub success. Never creates /v1/payouts.
 *
 * confirmed=true: Stripe returned a transfer id that is not failed/canceled/pending
 * (a normal v1 Transfer object often has no status). confirmed=false: transfer exists
 * but is still pending.
 * outcome=declined: Stripe clearly did not create the Transfer — safe to restore.
 * outcome=unknown: 409/429/5xx/network/timeout/idempotency — do not restore;
 * retry the same payout id, amount, destination, and idempotency key.
 */
export async function transferAffiliateAvailableBalance(
  env: Env,
  opts: { destinationAccountId: string; amountCents: number; payoutId: string; representativeId: string },
): Promise<AffiliateTransferResult> {
  if (opts.amountCents <= 0) return { ok: false, outcome: 'declined' }
  if (!hasRealConnectAccount(opts.destinationAccountId)) return { ok: false, outcome: 'declined' }
  if (!isLive(env)) return { ok: false, outcome: 'declined' }

  const params = new URLSearchParams({
    amount: String(opts.amountCents),
    currency: 'usd',
    destination: opts.destinationAccountId,
    transfer_group: opts.payoutId,
    'metadata[payout_id]': opts.payoutId,
    'metadata[representative_id]': opts.representativeId,
    'metadata[kind]': 'affiliate_available_withdrawal',
  })
  let res: Response
  try {
    res = await stripeFetch('https://api.stripe.com/v1/transfers', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': affiliateTransferIdempotencyKey(opts.payoutId),
      },
      body: params.toString(),
    })
  } catch {
    return { ok: false, outcome: 'unknown' }
  }

  let data: any = null
  try { data = await res.json() } catch { data = null }

  if (!res.ok) {
    return { ok: false, outcome: classifyAffiliateTransferFailure(res.status, data) }
  }

  const transferId = String(data?.id || '')
  if (!transferId || transferId.startsWith('tr_stub_')) return { ok: false, outcome: 'declined' }
  const status = String(data?.status || '').toLowerCase()
  if (data?.reversed === true || status === 'failed' || status === 'canceled' || status === 'cancelled') {
    return { ok: false, outcome: 'declined' }
  }
  if (status === 'pending') return { ok: true, transferId, confirmed: false }
  return { ok: true, transferId, confirmed: true }
}

export async function reverseRepresentativeTransfer(
  env: Env, transferId: string, invoiceId: string,
): Promise<{ reversalId: string } | null> {
  if (!transferId || transferId.startsWith('tr_stub_')) {
    return { reversalId: `trr_stub_${invoiceId}` }
  }
  if (!isLive(env)) return { reversalId: `trr_stub_${invoiceId}` }
  const reversal = await stripeForm(env, `transfers/${transferId}/reversals`, {
    'metadata[invoice_id]': invoiceId,
    'metadata[kind]': 'representative_commission_reversal',
  }, { idempotencyKey: `rep-comm-rev-${invoiceId}` })
  return { reversalId: String(reversal.id) }
}

export async function cancelSubscription(env: Env, subscriptionId: string, idempotencyKey?: string): Promise<void> {
  if (!isLive(env)) return
  // p411: a period-end cancel supersedes any scheduled plan switch (there
  // is no renewal for it to land on), and a schedule still attached from a
  // delivered switch must not block or later overwrite the cancellation.
  // Release first, then cancel the subscription as it stands. Callers clear
  // the local pending plan to match.
  await releaseSubscriptionSchedule(env, subscriptionId)
  await stripeForm(env, `subscriptions/${subscriptionId}`, { cancel_at_period_end: 'true' }, { idempotencyKey })
}

// Immediately end a subscription (used before restart re-creates one, so Stripe never
// carries two concurrent subscriptions for the same customer).
export async function cancelSubscriptionNow(env: Env, subscriptionId: string, idempotencyKey?: string): Promise<void> {
  if (!isLive(env)) return
  const headers: Record<string, string> = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` }
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  const res = await stripeFetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    method: 'DELETE',
    headers,
  })
  // Already-cancelled/missing subs are fine — the goal is just "not active anymore".
  if (!res.ok && res.status !== 404) {
    const data = await res.json().catch(() => null) as any
    const msg = data?.error?.message || ''
    if (!/No such subscription|canceled/i.test(msg)) throw new Error(msg || 'Stripe cancel failed')
  }
}

// Undo a pending cancellation (subscription still active, set to end at period close).
export async function resumeSubscription(env: Env, subscriptionId: string, idempotencyKey?: string): Promise<void> {
  await stripeForm(env, `subscriptions/${subscriptionId}`, { cancel_at_period_end: 'false' }, { idempotencyKey })
}

/**
 * Extend access on a live Stripe subscription by pushing trial_end into the future
 * (keeps the sub from billing until that date). Returns the synced period end.
 */
export async function extendStripeSubscription(
  env: Env, subscriptionId: string, periodEndUnix: number, idempotencyKey?: string,
): Promise<{ status: string; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean }> {
  const sub = await stripeForm(env, `subscriptions/${subscriptionId}`, {
    trial_end: String(Math.max(Math.floor(Date.now() / 1000) + 60, periodEndUnix)),
    cancel_at_period_end: 'false',
    proration_behavior: 'none',
  }, { idempotencyKey })
  return {
    status: String(sub.status || 'trialing'),
    currentPeriodEnd: subPeriodEnd(sub),
    cancelAtPeriodEnd: !!sub.cancel_at_period_end,
  }
}

// Restart a fully-ended subscription by creating a new one charged immediately to a card
// already on file. `error_if_incomplete` makes Stripe throw when the card can't be charged,
// so the caller can tell the user to add a new card instead of leaving a zombie subscription.
export async function createSubscriptionWithCard(
  env: Env, opts: { customerId: string; priceId: string; paymentMethod: string; idempotencyKey?: string },
): Promise<{ subscriptionId: string; status: string; currentPeriodEnd: string | null }> {
  const sub = await stripeForm(env, 'subscriptions', {
    customer: opts.customerId,
    'items[0][price]': opts.priceId,
    default_payment_method: opts.paymentMethod,
    payment_behavior: 'error_if_incomplete',
    'expand[0]': 'latest_invoice',
  }, { idempotencyKey: opts.idempotencyKey })
  return { subscriptionId: sub.id, status: sub.status, currentPeriodEnd: subPeriodEnd(sub) }
}

// Verify a Stripe webhook signature (HMAC-SHA256 over `${timestamp}.${payload}`).
// Rejects missing secrets, bad signatures, and payloads older than 5 minutes.
export async function verifyWebhook(env: Env, payload: string, sigHeader: string): Promise<boolean> {
  if (!env.STRIPE_WEBHOOK_SECRET) return false
  const parts = Object.fromEntries(sigHeader.split(',').map((kv) => kv.split('=')))
  const t = parts['t']; const v1 = parts['v1']
  if (!t || !v1) return false
  const ts = Number(t)
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.STRIPE_WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`))
  const expected = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
  // constant-time compare
  if (expected.length !== v1.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ v1.charCodeAt(i)
  return diff === 0
}