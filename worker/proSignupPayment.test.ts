import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { billingRouter } from './routes/billing'
import {
  attachStripeSubscriptionByCustomer,
  clearProSignupPaymentForStripeSubscription,
  clearProSignupPaymentRequired,
  recordBillingEvent,
  setProSignupPaymentRequired,
  setSubscriptionStatusByStripeId,
  upsertSubscription,
} from './db/queries'
import {
  newProSignupPaymentBlocked,
  shouldMintDevSubscription,
  subscriptionEntitlesPro,
  unpaidNewProBillingPath,
} from './services/proSignupPayment'

const SECRET = 'whsec_pro_signup_payment'
const workerDir = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(workerDir, '..')

function read(rel: string) {
  return readFileSync(path.join(root, rel), 'utf8')
}

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() {
              const res = stmt.run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
            async first<T>() {
              return (stmt.get(...args) as T | undefined) ?? null
            },
            async all() {
              return { results: stmt.all(...args) }
            },
          }
        },
      }
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      email TEXT NOT NULL,
      referred_by_representative_id TEXT,
      pro_signup_payment_required INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      plan TEXT NOT NULL,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      status TEXT NOT NULL,
      current_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'stripe', external_id TEXT,
      updated_at TEXT
    );
    CREATE TABLE billing_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      stripe_event_id TEXT UNIQUE,
      type TEXT NOT NULL,
      amount_cents INTEGER,
      payload TEXT,
      created_at TEXT
    );
  `)
  return sqlite
}

const localEnv = { WORKER_ENV: 'local' } as any
const prodEnv = { WORKER_ENV: 'production', STRIPE_SECRET_KEY: 'sk_live_test' } as any

test('new pro signup payment is server subscription state, not a success URL', () => {
  const unpaid = { role: 'pro', pro_signup_payment_required: 1 }
  assert.equal(newProSignupPaymentBlocked(localEnv, unpaid, null), true)
  assert.equal(newProSignupPaymentBlocked(localEnv, unpaid, { status: 'incomplete' }), true)
  assert.equal(newProSignupPaymentBlocked(localEnv, unpaid, { status: 'past_due' }), true)
  assert.equal(newProSignupPaymentBlocked(localEnv, unpaid, { status: 'canceled' }), true)
  assert.equal(newProSignupPaymentBlocked(localEnv, unpaid, { status: 'unpaid' }), true)
  assert.equal(unpaidNewProBillingPath(unpaid), '/billing')

  assert.equal(newProSignupPaymentBlocked(localEnv, unpaid, {
    status: 'active', stripe_subscription_id: 'sub_stub_abcd',
  }), false)
  assert.equal(subscriptionEntitlesPro(prodEnv, {
    status: 'active', stripe_subscription_id: 'sub_stub_abcd', current_period_end: '2099-01-01T00:00:00.000Z',
  }), false)
  assert.equal(newProSignupPaymentBlocked(prodEnv, unpaid, {
    status: 'active', stripe_subscription_id: 'sub_live_123', current_period_end: '2099-01-01T00:00:00.000Z',
  }), false)
  assert.equal(subscriptionEntitlesPro(prodEnv, {
    status: 'trialing', stripe_subscription_id: 'sub_stub_comp_year', current_period_end: '2099-01-01T00:00:00.000Z',
  }), true)
})

test('existing pros are not forced through signup payment', () => {
  const paid = { role: 'pro', pro_signup_payment_required: 0 }
  const lapsed = { role: 'pro', pro_signup_payment_required: 0 }
  assert.equal(newProSignupPaymentBlocked(prodEnv, paid, {
    status: 'active', stripe_subscription_id: 'sub_live_old', current_period_end: '2099-01-01T00:00:00.000Z',
  }), false)
  assert.equal(newProSignupPaymentBlocked(prodEnv, lapsed, { status: 'past_due', stripe_subscription_id: 'sub_live_old' }), false)
  assert.equal(newProSignupPaymentBlocked(localEnv, { role: 'pro' }, null), false)
  assert.equal(newProSignupPaymentBlocked(localEnv, { role: 'realtor', pro_signup_payment_required: 1 }, null), false)
  assert.equal(unpaidNewProBillingPath(paid), null)
  assert.equal(unpaidNewProBillingPath({ role: 'realtor', pro_signup_payment_required: 1 }), null)
})

test('local stub is minted for realtors and not for new pros', () => {
  assert.equal(shouldMintDevSubscription('realtor', localEnv), true)
  assert.equal(shouldMintDevSubscription('pro', localEnv), false)
  assert.equal(shouldMintDevSubscription('homeowner', localEnv), false)
  assert.equal(shouldMintDevSubscription('realtor', prodEnv), false)
  assert.equal(shouldMintDevSubscription('realtor', { WORKER_ENV: 'local', STRIPE_SECRET_KEY: 'sk_test_x' } as any), false)
})

test('signup flag, referral, and subscription rows stay single through retry and webhook replay', async () => {
  const sqlite = openDb()
  const db = d1(sqlite) as any
  sqlite.prepare(
    `INSERT INTO users (id, role, email, referred_by_representative_id, pro_signup_payment_required)
     VALUES ('pro_1', 'pro', 'new@example.com', 'rep_1', 0)`,
  ).run()

  await setProSignupPaymentRequired(db, 'pro_1')
  await setProSignupPaymentRequired(db, 'pro_1')
  const flagged = sqlite.prepare(
    'SELECT pro_signup_payment_required AS flag, referred_by_representative_id AS rep FROM users WHERE id = ?',
  ).get('pro_1') as { flag: number; rep: string }
  assert.equal(flagged.flag, 1)
  assert.equal(flagged.rep, 'rep_1')

  await upsertSubscription(db, {
    user_id: 'pro_1', plan: 'pro_monthly', status: 'incomplete', stripe_customer_id: 'cus_1',
  })
  await upsertSubscription(db, {
    user_id: 'pro_1', plan: 'pro_monthly', status: 'incomplete', stripe_customer_id: 'cus_1',
  })
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM subscriptions').get() as { n: number }).n, 1)
  await attachStripeSubscriptionByCustomer(db, 'cus_1', 'sub_live_1')
  await attachStripeSubscriptionByCustomer(db, 'cus_1', 'sub_other')
  const linked = sqlite.prepare('SELECT stripe_subscription_id AS id, status FROM subscriptions WHERE user_id = ?').get('pro_1') as { id: string; status: string }
  assert.equal(linked.id, 'sub_live_1')
  assert.equal(linked.status, 'incomplete')

  await clearProSignupPaymentForStripeSubscription(db, 'sub_live_1')
  assert.equal((sqlite.prepare('SELECT pro_signup_payment_required AS flag FROM users WHERE id = ?').get('pro_1') as { flag: number }).flag, 1)

  await setSubscriptionStatusByStripeId(db, 'sub_live_1', 'past_due', null, undefined)
  await clearProSignupPaymentForStripeSubscription(db, 'sub_live_1')
  assert.equal((sqlite.prepare('SELECT pro_signup_payment_required AS flag FROM users WHERE id = ?').get('pro_1') as { flag: number }).flag, 1)

  await setSubscriptionStatusByStripeId(db, 'sub_live_1', 'active', '2099-01-01T00:00:00.000Z', 0)
  await clearProSignupPaymentForStripeSubscription(db, 'sub_live_1')
  await clearProSignupPaymentRequired(db, 'pro_1')
  const paid = sqlite.prepare(
    'SELECT pro_signup_payment_required AS flag, referred_by_representative_id AS rep FROM users WHERE id = ?',
  ).get('pro_1') as { flag: number; rep: string }
  assert.equal(paid.flag, 0)
  assert.equal(paid.rep, 'rep_1')
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM subscriptions').get() as { n: number }).n, 1)

  const first = await recordBillingEvent(db, { stripe_event_id: 'evt_1', type: 'invoice.paid', amount_cents: 999 })
  const second = await recordBillingEvent(db, { stripe_event_id: 'evt_1', type: 'invoice.paid', amount_cents: 999 })
  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM billing_events').get() as { n: number }).n, 1)
  sqlite.close()
})

async function signedPayload(body: unknown) {
  const payload = JSON.stringify(body)
  const timestamp = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const raw = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${payload}`))
  const signature = [...new Uint8Array(raw)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return { payload, header: `t=${timestamp},v1=${signature}` }
}

async function postEvent(db: ReturnType<typeof d1>, body: unknown) {
  const { payload, header } = await signedPayload(body)
  const res = await billingRouter.request('/webhooks/stripe', {
    method: 'POST',
    headers: { 'Stripe-Signature': header, 'Content-Type': 'application/json' },
    body: payload,
  }, {
    WORKER_ENV: 'local',
    STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: SECRET,
    DB: db,
  } as any)
  const json = await res.json() as { received?: boolean; duplicate?: boolean; error?: string }
  return { status: res.status, json }
}

test('verified webhook activates signup payment and a replay does not duplicate rows', async () => {
  const sqlite = openDb()
  const db = d1(sqlite)
  sqlite.prepare(
    `INSERT INTO users (id, role, email, referred_by_representative_id, pro_signup_payment_required)
     VALUES ('pro_1', 'pro', 'new@example.com', 'rep_9', 1)`,
  ).run()
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end)
     VALUES ('row_1', 'pro_1', 'pro_monthly', 'cus_1', 'sub_live_1', 'incomplete', 0)`,
  ).run()

  const originalFetch = globalThis.fetch
  // p362: webhook membership state is retrieved from Stripe as it is
  // now, so the fixture Stripe subscription moves with each event.
  let stripeStatus = 'incomplete'
  globalThis.fetch = async () => new Response(JSON.stringify({
    id: 'sub_live_1',
    status: stripeStatus,
    customer: 'cus_1',
    cancel_at_period_end: false,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  let checkout
  try {
    checkout = await postEvent(db, {
      id: 'evt_checkout',
      type: 'checkout.session.completed',
      livemode: false,
      data: { object: { mode: 'subscription', customer: 'cus_1', subscription: 'sub_live_1', payment_status: 'paid' } },
    })
  } finally {
    // The fixture Stripe stays up for the events below; restored at the end.
  }
  assert.equal(checkout.status, 200)
  assert.equal(checkout.json.received, true)
  assert.equal((sqlite.prepare('SELECT status FROM subscriptions WHERE user_id = ?').get('pro_1') as { status: string }).status, 'incomplete')
  assert.equal((sqlite.prepare('SELECT pro_signup_payment_required AS flag FROM users WHERE id = ?').get('pro_1') as { flag: number }).flag, 1)

  stripeStatus = 'past_due'
  const failed = await postEvent(db, {
    id: 'evt_failed',
    type: 'invoice.payment_failed',
    livemode: false,
    data: { object: { subscription: 'sub_live_1' } },
  })
  assert.equal(failed.status, 200)
  assert.equal((sqlite.prepare('SELECT status FROM subscriptions WHERE user_id = ?').get('pro_1') as { status: string }).status, 'past_due')
  assert.equal((sqlite.prepare('SELECT pro_signup_payment_required AS flag FROM users WHERE id = ?').get('pro_1') as { flag: number }).flag, 1)

  stripeStatus = 'active'
  const paid = await postEvent(db, {
    id: 'evt_paid',
    type: 'customer.subscription.updated',
    livemode: false,
    data: { object: { id: 'sub_live_1', status: 'active', cancel_at_period_end: false } },
  })
  assert.equal(paid.status, 200)
  assert.equal((sqlite.prepare('SELECT status FROM subscriptions WHERE user_id = ?').get('pro_1') as { status: string }).status, 'active')
  assert.equal((sqlite.prepare('SELECT pro_signup_payment_required AS flag FROM users WHERE id = ?').get('pro_1') as { flag: number }).flag, 0)
  assert.equal((sqlite.prepare('SELECT referred_by_representative_id AS rep FROM users WHERE id = ?').get('pro_1') as { rep: string }).rep, 'rep_9')

  const replay = await postEvent(db, {
    id: 'evt_paid',
    type: 'customer.subscription.updated',
    livemode: false,
    data: { object: { id: 'sub_live_1', status: 'active', cancel_at_period_end: false } },
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.json.duplicate, true)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM subscriptions').get() as { n: number }).n, 1)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM billing_events').get() as { n: number }).n, 3)
  globalThis.fetch = originalFetch
  sqlite.close()
})

test('signup payment wiring reuses the existing Stripe gate', () => {
  const auth = read('worker/routes/auth.ts')
  const apple = read('worker/auth/appleAccount.ts')
  const billing = read('worker/routes/billing.ts')
  const gate = read('worker/middleware/requireSubscription.ts')
  const page = read('frontend/src/app/pages/BillingPage.tsx')
  const login = read('frontend/src/app/pages/LoginPage.tsx')

  assert.equal((auth.match(/await markNewProSignupPaymentRequired/g) || []).length, 5) // 5th site: /auth/complete-signup creates held paid accounts the same way
  assert.match(apple, /await markNewProSignupPaymentRequired/)
  assert.match(auth, /shouldMintDevSubscription/)
  assert.equal(auth.includes("(role === 'pro' || role === 'realtor') && !isLive"), false)
  assert.match(auth, /maybeAttributeRepresentative/)

  const gateAt = gate.indexOf('newProSignupPaymentBlocked')
  const stubReturn = gate.indexOf('if (!isLive(c.env)) return next()')
  assert.ok(gateAt > 0 && stubReturn > gateAt)

  assert.match(billing, /checkout\.session\.completed/)
  assert.match(billing, /getSubscriptionState/)
  assert.match(billing, /processPaidInvoiceForRepresentative/)
  assert.match(billing, /state\.clientSecret && \(state\.status === 'incomplete'/)
  assert.match(billing, /ensureCustomer/)
  assert.equal(page.includes("get('success')"), false)
  assert.equal(page.includes('get("success")'), false)
  assert.match(login, /proNeedsSignupPayment/)
  assert.match(read('worker/db/migrations/0062_pro_signup_payment.sql'), /ADD COLUMN pro_signup_payment_required/)
  assert.equal(read('worker/db/migrations/0062_pro_signup_payment.sql').includes('DROP '), false)
})
