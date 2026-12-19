// p411 (Dec 16): the two Stripe money bugs the staging test proved.
// 1) A monthly<->annual switch must go through a Subscription Schedule,
//    never an immediate Price swap (Stripe resets the billing date on an
//    interval change, which turned a paid month into ~11 free months).
// 2) A held signup's first payment must land in customer history even
//    though its webhooks arrived before the account existed, exactly once
//    across webhook, signup completion, and /billing/confirm.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  applyPendingPlanIfDue, getSubscription, insertRepresentative,
  recordBillingEvent, setPendingPlanChange, upsertSubscription,
} from './db/queries'
import { processPaidInvoiceForRepresentative } from './services/repCommission'
import {
  cancelSubscription, releaseSubscriptionSchedule, scheduleSubscriptionPriceChange,
} from './services/stripe'
import { applyPaidPeriod, recordStripePaidPeriod } from './services/subscriptionEvents'

// ---------------------------------------------------------------- mock Stripe
const env = { STRIPE_SECRET_KEY: 'sk_' + 'test_fixture', WORKER_ENV: 'staging' } as any
const NOW = Math.floor(Date.now() / 1000)
const DAY = 86_400

type Call = { method: string; path: string; params: URLSearchParams }

async function withStripe(
  handler: (call: Call) => { status?: number; body: any } | null,
  run: (calls: Call[]) => Promise<void>,
) {
  const calls: Call[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input: any, init: any = {}) => {
    const url = String(input)
    assert.ok(url.startsWith('https://api.stripe.com/v1/'), url)
    const call: Call = {
      method: init.method ?? 'GET',
      path: url.slice('https://api.stripe.com/v1/'.length).split('?')[0],
      params: new URLSearchParams(init.body ?? ''),
    }
    calls.push(call)
    const res = handler(call)
    assert.ok(res, `unexpected Stripe call ${call.method} ${call.path}`)
    return new Response(JSON.stringify(res!.body), {
      status: res!.status ?? 200, headers: { 'Content-Type': 'application/json' },
    })
  }
  try { await run(calls) } finally { globalThis.fetch = original }
}

function stripeSub(over: any = {}) {
  return {
    id: 'sub_1', status: 'active', cancel_at_period_end: false, schedule: null,
    items: { data: [{ id: 'si_1', price: { id: 'price_monthly' }, current_period_end: NOW + 20 * DAY }] },
    ...over,
  }
}
function phase(over: any = {}) {
  return {
    start_date: NOW - 10 * DAY, end_date: NOW + 20 * DAY,
    items: [{ price: 'price_monthly', quantity: 1, metadata: {}, tax_rates: [] }],
    metadata: { pending_signup_id: 'held_1' }, currency: 'usd',
    collection_method: 'charge_automatically', trial_end: null, discounts: null,
    default_tax_rates: [], default_payment_method: null,
    ...over,
  }
}

test('monthly -> annual schedules the new price at period end and never writes the subscription', async () => {
  await withStripe((c) => {
    if (c.method === 'GET' && c.path === 'subscriptions/sub_1') return { body: stripeSub() }
    if (c.method === 'POST' && c.path === 'subscription_schedules') {
      return { body: { id: 'sub_sched_1', status: 'active', current_phase: { start_date: NOW - 10 * DAY, end_date: NOW + 20 * DAY }, phases: [phase()] } }
    }
    if (c.method === 'POST' && c.path === 'subscription_schedules/sub_sched_1') return { body: { id: 'sub_sched_1', status: 'active' } }
    return null
  }, async (calls) => {
    const out = await scheduleSubscriptionPriceChange(env, 'sub_1', 'price_annual', 'year')
    assert.equal(out.effectiveAt, new Date((NOW + 20 * DAY) * 1000).toISOString())
    // The bug itself: no POST to the subscription, so no item swap, no
    // billing-date reset, no invoice today.
    assert.equal(calls.filter((c) => c.method === 'POST' && c.path.startsWith('subscriptions/')).length, 0)
    assert.equal(calls[1].params.get('from_subscription'), 'sub_1')
    const p = calls[2].params
    assert.equal(p.get('end_behavior'), 'release')
    assert.equal(p.get('proration_behavior'), 'none')
    // Current phase exactly as paid.
    assert.equal(p.get('phases[0][items][0][price]'), 'price_monthly')
    assert.equal(p.get('phases[0][start_date]'), String(NOW - 10 * DAY))
    assert.equal(p.get('phases[0][end_date]'), String(NOW + 20 * DAY))
    assert.equal(p.get('phases[0][metadata][pending_signup_id]'), 'held_1')
    // New plan only from that boundary, one year, then release.
    assert.equal(p.get('phases[1][items][0][price]'), 'price_annual')
    assert.equal(p.get('phases[1][duration][interval]'), 'year')
    assert.equal(p.get('phases[1][duration][interval_count]'), '1')
    assert.equal(p.get('phases[1][start_date]'), null)
    assert.equal(p.get('phases[1][metadata][pending_signup_id]'), 'held_1')
  })
})

test('annual -> monthly rewrites an existing schedule: past phase dropped, future replaced', async () => {
  const start = NOW - 100 * DAY, end = NOW + 265 * DAY
  const current = phase({
    start_date: start, end_date: end,
    items: [{ price: 'price_annual', quantity: 1, metadata: {}, tax_rates: [] }],
  })
  await withStripe((c) => {
    if (c.method === 'GET' && c.path === 'subscriptions/sub_1') {
      return { body: stripeSub({ schedule: 'sub_sched_9', items: { data: [{ id: 'si_1', price: { id: 'price_annual' }, current_period_end: end }] } }) }
    }
    if (c.method === 'GET' && c.path === 'subscription_schedules/sub_sched_9') {
      return { body: { id: 'sub_sched_9', status: 'active', current_phase: { start_date: start, end_date: end }, phases: [
        phase({ start_date: start - 30 * DAY, end_date: start }),
        current,
        phase({ start_date: end, end_date: end + 365 * DAY, items: [{ price: 'price_annual', quantity: 1 }] }),
      ] } }
    }
    if (c.method === 'POST' && c.path === 'subscription_schedules/sub_sched_9') return { body: { id: 'sub_sched_9' } }
    return null
  }, async (calls) => {
    const out = await scheduleSubscriptionPriceChange(env, 'sub_1', 'price_monthly', 'month')
    assert.equal(out.effectiveAt, new Date(end * 1000).toISOString())
    assert.equal(calls.filter((c) => c.path === 'subscription_schedules').length, 0) // no second schedule
    const p = calls[2].params
    assert.equal(p.get('phases[0][items][0][price]'), 'price_annual')
    assert.equal(p.get('phases[0][end_date]'), String(end))
    assert.equal(p.get('phases[1][items][0][price]'), 'price_monthly')
    assert.equal(p.get('phases[1][duration][interval]'), 'month')
    assert.equal(p.get('phases[2][items][0][price]'), null)
  })
})

test('cancel switch releases the schedule; no schedule is already undone', async () => {
  let scheduled = true
  await withStripe((c) => {
    if (c.method === 'GET') return { body: stripeSub({ schedule: scheduled ? 'sub_sched_1' : null }) }
    if (c.path === 'subscription_schedules/sub_sched_1/release') { scheduled = false; return { body: { id: 'sub_sched_1', status: 'released' } } }
    return null
  }, async (calls) => {
    assert.equal(await releaseSubscriptionSchedule(env, 'sub_1'), true)
    assert.equal(await releaseSubscriptionSchedule(env, 'sub_1'), false)
    assert.equal(calls.filter((c) => c.method === 'POST' && c.path.startsWith('subscriptions/')).length, 0)
  })
})

test('period-end cancel releases the schedule first, then cancels as it stands', async () => {
  await withStripe((c) => {
    if (c.method === 'GET') return { body: stripeSub({ schedule: 'sub_sched_1' }) }
    if (c.path.endsWith('/release')) return { body: { id: 'sub_sched_1', status: 'released' } }
    if (c.path === 'subscriptions/sub_1') return { body: { id: 'sub_1', cancel_at_period_end: true } }
    return null
  }, async (calls) => {
    await cancelSubscription(env, 'sub_1')
    assert.deepEqual(calls.map((c) => c.path), [
      'subscriptions/sub_1', 'subscription_schedules/sub_sched_1/release', 'subscriptions/sub_1',
    ])
    assert.equal(calls[2].params.get('cancel_at_period_end'), 'true')
    assert.equal(calls[2].params.get('items[0][price]'), null)
  })
})

test('cancel-at-period-end and non-active subscriptions are refused before any schedule', async () => {
  for (const over of [{ cancel_at_period_end: true }, { status: 'past_due' }]) {
    await withStripe((c) => (c.method === 'GET' ? { body: stripeSub(over) } : null), async (calls) => {
      await assert.rejects(
        scheduleSubscriptionPriceChange(env, 'sub_1', 'price_annual', 'year'),
        (e: any) => e.code === 'cancel_at_period_end' || e.code === 'not_active',
      )
      assert.equal(calls.length, 1)
    })
  }
})

test('a failed schedule update rolls the new schedule back and throws (no local pending)', async () => {
  await withStripe((c) => {
    if (c.method === 'GET') return { body: stripeSub() }
    if (c.path === 'subscription_schedules') {
      return { body: { id: 'sub_sched_1', status: 'active', current_phase: { start_date: NOW - 10 * DAY, end_date: NOW + 20 * DAY }, phases: [phase()] } }
    }
    if (c.path === 'subscription_schedules/sub_sched_1') return { status: 400, body: { error: { message: 'phase invalid' } } }
    if (c.path === 'subscription_schedules/sub_sched_1/release') return { body: { id: 'sub_sched_1', status: 'released' } }
    return null
  }, async (calls) => {
    await assert.rejects(scheduleSubscriptionPriceChange(env, 'sub_1', 'price_annual', 'year'), /phase invalid/)
    assert.equal(calls.at(-1)!.path, 'subscription_schedules/sub_sched_1/release')
  })
})

test('a phase that does not match the paid period fails closed', async () => {
  await withStripe((c) => {
    if (c.method === 'GET') return { body: stripeSub() }
    if (c.path === 'subscription_schedules') {
      const bad = phase({ end_date: NOW + 365 * DAY })
      return { body: { id: 'sub_sched_1', status: 'active', current_phase: { start_date: bad.start_date, end_date: bad.end_date }, phases: [bad] } }
    }
    if (c.path.endsWith('/release')) return { body: { id: 'sub_sched_1', status: 'released' } }
    return null
  }, async (calls) => {
    await assert.rejects(scheduleSubscriptionPriceChange(env, 'sub_1', 'price_annual', 'year'), /does not match the paid period/)
    assert.equal(calls.filter((c) => c.path === 'subscription_schedules/sub_sched_1').length, 0)
  })
})

// ---------------------------------------------------------------- DB landing
function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql.replace(/\?(\d+)/g, '?'))
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async run() { const r = stmt.run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null },
            async all<T>() { return { results: stmt.all(...args) as T[] } },
          }
        },
      }
    },
  } as unknown as D1Database
}
function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
  CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, full_name TEXT, status TEXT DEFAULT 'active', referred_by_representative_id TEXT, deleted_at TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE representatives (user_id TEXT PRIMARY KEY, referral_code TEXT UNIQUE, status TEXT DEFAULT 'active', stripe_connect_account_id TEXT, stripe_connect_onboarded_at TEXT, bank_account_holder_name TEXT, bank_name TEXT, bank_account_last4 TEXT, bank_routing_last4 TEXT, payouts_enabled INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
  CREATE TABLE representative_commissions (id TEXT PRIMARY KEY, representative_id TEXT, service_provider_id TEXT, stripe_invoice_id TEXT UNIQUE, stripe_payment_intent_id TEXT, stripe_transfer_id TEXT, stripe_transfer_reversal_id TEXT, amount_cents INTEGER, platform_amount_cents INTEGER, status TEXT, billing_period_start TEXT, billing_period_end TEXT, failed_reason TEXT, created_at TEXT DEFAULT '2026-01-01', paid_at TEXT, reversed_at TEXT, release_at TEXT, available_at TEXT, canceled_at TEXT, canceled_reason TEXT, payout_id TEXT, hold_days INTEGER, payment_at TEXT, payment_period_id TEXT, dispute_id TEXT, frozen_at TEXT);
  CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT UNIQUE, plan TEXT, stripe_customer_id TEXT, stripe_subscription_id TEXT, status TEXT, current_period_end TEXT, cancel_at_period_end INTEGER DEFAULT 0, source TEXT DEFAULT 'stripe', external_id TEXT, card_fingerprint TEXT, pending_plan TEXT, pending_plan_effective_at TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE subscription_payment_periods (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, external_subscription_id TEXT, external_payment_id TEXT UNIQUE, plan TEXT, amount_cents INTEGER, period_start TEXT, period_end TEXT, card_fingerprint TEXT, created_at TEXT);
  CREATE TABLE billing_events (id TEXT PRIMARY KEY, user_id TEXT, stripe_event_id TEXT UNIQUE, type TEXT, amount_cents INTEGER, payload TEXT, created_at TEXT DEFAULT '2026-01-01');
  CREATE TABLE billing_refund_tombstones (source TEXT, external_payment_id TEXT, PRIMARY KEY(source, external_payment_id));
  `)
  return { sqlite, db: d1(sqlite) }
}
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000)
const invoice = (id: string, cents: number, start: string, end: string, sub = 'sub_1') => ({
  id, subscription: sub, amount_paid: cents,
  lines: { data: [{ period: { start: unix(start), end: unix(end) } }] },
})
const count = (sqlite: DatabaseSync, sql: string) => (sqlite.prepare(sql).get() as any).n as number

test('held signup: webhook first, completion records history once, confirm and replay add nothing', async () => {
  const { sqlite, db } = openDb()
  const first = invoice('in_first', 999, '2026-12-16T00:00:00.000Z', '2027-01-16T00:00:00.000Z')
  // Webhook before the account exists: nobody to attach it to.
  await recordStripePaidPeriod({ DB: db } as any, first, 'sub_1')
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM billing_events'), 0)
  // /auth/complete-signup creates the row, then records the same invoice.
  sqlite.prepare("INSERT INTO users (id, role, email) VALUES ('pro-1','pro','p@example.com')").run()
  await upsertSubscription(db, {
    user_id: 'pro-1', plan: 'pro_monthly', status: 'active', stripe_customer_id: 'cus_1',
    stripe_subscription_id: 'sub_1', current_period_end: '2027-01-16T00:00:00.000Z', source: 'stripe',
  })
  await recordStripePaidPeriod({ DB: db } as any, first, 'sub_1')
  const history = sqlite.prepare("SELECT * FROM billing_events WHERE stripe_event_id='history:stripe:in_first'").all() as any[]
  assert.equal(history.length, 1)
  assert.equal(history[0].user_id, 'pro-1')
  assert.equal(history[0].type, 'invoice.paid')
  assert.equal(history[0].amount_cents, 999)
  // /billing/confirm uses the same key; a webhook replay too.
  assert.equal(await recordBillingEvent(db, {
    user_id: 'pro-1', type: 'invoice.paid', amount_cents: 999, stripe_event_id: 'history:stripe:in_first',
  }), false)
  await recordStripePaidPeriod({ DB: db } as any, first, 'sub_1')
  assert.equal(count(sqlite, "SELECT COUNT(*) n FROM billing_events WHERE stripe_event_id='history:stripe:in_first'"), 1)
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM subscription_payment_periods'), 1)
  // A $0 trial invoice is not a payment.
  await recordStripePaidPeriod({ DB: db } as any,
    invoice('in_trial', 0, '2027-01-16T00:00:00.000Z', '2027-01-30T00:00:00.000Z'), 'sub_1')
  assert.equal(count(sqlite, "SELECT COUNT(*) n FROM billing_events WHERE stripe_event_id='history:stripe:in_trial'"), 0)
})

test('renewal flip: annual period, $3 per eligible month never upfront, replay changes nothing', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare("INSERT INTO users (id, role, email) VALUES ('rep-1','homeowner','r@example.com')").run()
  await insertRepresentative(db, 'rep-1', 'REP41101')
  sqlite.prepare("INSERT INTO users (id, role, email, referred_by_representative_id) VALUES ('pro-1','pro','p@example.com','rep-1')").run()
  await upsertSubscription(db, {
    user_id: 'pro-1', plan: 'pro_monthly', status: 'active', stripe_customer_id: 'cus_1',
    stripe_subscription_id: 'sub_1', current_period_end: '2027-01-16T00:00:00.000Z', source: 'stripe',
  })
  const first = invoice('in_first', 999, '2026-12-16T00:00:00.000Z', '2027-01-16T00:00:00.000Z')
  await processPaidInvoiceForRepresentative({ DB: db } as any, first)
  await recordStripePaidPeriod({ DB: db } as any, first, 'sub_1')
  await setPendingPlanChange(db, 'pro-1', 'pro_annual', '2027-01-16T00:00:00.000Z')
  // A delayed copy of the old invoice must not flip the switch early.
  assert.equal(await applyPendingPlanIfDue(db, 'sub_1', '2026-12-16T00:00:00.000Z'), null)

  const renewal = invoice('in_annual', 9999, '2027-01-16T00:00:00.000Z', '2028-01-16T00:00:00.000Z')
  const land = async () => {
    await applyPendingPlanIfDue(db, 'sub_1', '2027-01-16T00:00:00.000Z')
    await processPaidInvoiceForRepresentative({ DB: db } as any, renewal)
    await recordStripePaidPeriod({ DB: db } as any, renewal, 'sub_1')
  }
  await land()
  await land() // webhook replay / out-of-order redelivery
  const sub = await getSubscription(db, 'pro-1')
  assert.equal(sub.plan, 'pro_annual')
  assert.equal(sub.pending_plan, null)
  const period = sqlite.prepare("SELECT * FROM subscription_payment_periods WHERE external_payment_id='in_annual'").get() as any
  assert.equal(period.plan, 'pro_annual')
  assert.equal(period.amount_cents, 9999)
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM subscription_payment_periods'), 2)
  assert.equal(count(sqlite, "SELECT COUNT(*) n FROM billing_events WHERE stripe_event_id LIKE 'history:stripe:%'"), 2)
  const rows = sqlite.prepare(
    "SELECT * FROM representative_commissions WHERE stripe_invoice_id LIKE 'in_annual%' ORDER BY billing_period_start",
  ).all() as any[]
  assert.equal(rows.length, 12)
  assert.ok(rows.every((r) => r.amount_cents === 300))
  assert.equal(new Set(rows.map((r) => r.release_at)).size, 12) // one hold per month, never $36 upfront
  assert.ok(rows[11].release_at > '2028-01-01')
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM representative_commissions'), 13) // no overlap double
})

test('annual -> monthly flip ledgers the monthly renewal; Apple sandbox invents no history', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare("INSERT INTO users (id, role, email) VALUES ('pro-1','pro','p@example.com')").run()
  await upsertSubscription(db, {
    user_id: 'pro-1', plan: 'pro_annual', status: 'active', stripe_customer_id: 'cus_1',
    stripe_subscription_id: 'sub_1', current_period_end: '2027-12-16T00:00:00.000Z', source: 'stripe',
  })
  await setPendingPlanChange(db, 'pro-1', 'pro_monthly', '2027-12-16T00:00:00.000Z')
  assert.deepEqual(await applyPendingPlanIfDue(db, 'sub_1', '2027-12-16T00:00:00.000Z'), { user_id: 'pro-1', plan: 'pro_monthly' })
  await recordStripePaidPeriod({ DB: db } as any,
    invoice('in_m', 999, '2027-12-16T00:00:00.000Z', '2028-01-16T00:00:00.000Z'), 'sub_1')
  assert.equal((await getSubscription(db, 'pro-1')).plan, 'pro_monthly')
  assert.equal((sqlite.prepare("SELECT plan FROM subscription_payment_periods WHERE external_payment_id='in_m'").get() as any).plan, 'pro_monthly')

  sqlite.prepare("INSERT INTO users (id, role, email) VALUES ('pro-2','pro','q@example.com')").run()
  await applyPaidPeriod({ DB: db } as any, {
    userId: 'pro-2', source: 'apple', externalSubscriptionId: 'orig', externalPaymentId: 'tx-sandbox',
    plan: 'pro_monthly', amountCents: 999, periodStart: '2027-01-01T00:00:00.000Z',
    periodEnd: '2027-02-01T00:00:00.000Z', environment: 'Sandbox',
  })
  assert.equal(count(sqlite, "SELECT COUNT(*) n FROM billing_events WHERE user_id='pro-2'"), 0)
  assert.equal(count(sqlite, "SELECT COUNT(*) n FROM representative_commissions WHERE service_provider_id='pro-2'"), 0)
})

test('wiring guards: schedule only, store refusal first, history in the one doorway', () => {
  const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url).href), 'utf8')
  const billing = read('./routes/billing.ts')
  const auth = read('./routes/auth.ts')
  assert.equal(billing.includes('updateSubscriptionPrice'), false)
  assert.match(billing, /scheduleSubscriptionPriceChange\(\s*\n?\s*c\.env, sub\.stripe_subscription_id!, priceId, PLANS\[plan\]\.interval\)/)
  assert.match(billing, /releaseSubscriptionSchedule\(c\.env, sub\.stripe_subscription_id!\)/)
  // Store-managed subs are refused before any Stripe schedule work.
  const planChange = billing.slice(billing.indexOf("billingRouter.post('/billing/plan-change'"), billing.indexOf("billingRouter.post('/billing/cancel-plan-change'"))
  assert.ok(planChange.indexOf('storeRefusal') < planChange.indexOf('scheduleSubscriptionPriceChange'))
  assert.ok(planChange.indexOf('scheduleSubscriptionPriceChange') < planChange.indexOf('setPendingPlanChange'))
  // Held signup completion records the Stripe invoice through the doorway
  // that now writes history; the stub branch writes no payment history.
  assert.match(auth, /recordStripePaidPeriod\(c\.env, stripeSignup\.latestInvoice, stripeSignup\.subscriptionId\)/)
  assert.match(read('./services/subscriptionEvents.ts'), /'history:stripe:' \+ invoice\.id/)
  assert.equal(auth.includes('history:stripe:'), false)
})
