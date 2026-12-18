// p362: targeted backend reliability fixes from Gabriel's proactive
// engineering review. Each test names the confirmed failure it pins:
// swallowed Stripe errors minting a second subscription, a payment
// ledger that treated every error as a duplicate and never repaired a
// half-landed payment, out-of-order Apple/Stripe status events, races
// on Client Progress links / Realtor Requests / Junk It bids, document
// links to other people's records, and unbounded external calls.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import {
  acceptJunkItTx, completeBookingAutomatically, createRealtorConsultRequest,
  getSubscription, insertPaymentPeriodIfAbsent, insertPortalTokenIfNoActive,
  insertRepresentative, setMembershipCancelFlagByExternalId, upsertJunkItBid,
} from './db/queries'
import { applyPaidPeriod } from './services/subscriptionEvents'
import { applyAppleEvent, type AppleConfig } from './services/appleNotifications'
import { fetchWithTimeout } from './services/fetchTimeout'
import { billingRouter } from './routes/billing'
import { documentsRouter } from './routes/documents'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            sql, args,
            async run() {
              const r = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(r.changes ?? 0) } }
            },
            async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
            async all<T>() { return { results: sqlite.prepare(sql).all(...args) as T[] } },
          }
        },
        async run() {
          const r = sqlite.prepare(sql).run()
          return { meta: { changes: Number(r.changes ?? 0) } }
        },
        async first<T>() { return (sqlite.prepare(sql).get() as T | undefined) ?? null },
        async all<T>() { return { results: sqlite.prepare(sql).all() as T[] } },
      }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      return stmts.map((st) => {
        const r = sqlite.prepare(st.sql).run(...st.args)
        return { meta: { changes: Number(r.changes ?? 0) } }
      })
    },
  } as unknown as D1Database
}

const SCHEMA = `
CREATE TABLE blocked_users (
  blocker_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE TABLE users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL, full_name TEXT,
  phone TEXT, address TEXT, avatar_key TEXT, lat REAL, lng REAL,
  status TEXT NOT NULL DEFAULT 'active', referred_by_representative_id TEXT,
  pro_signup_payment_required INTEGER DEFAULT 0,
  deleted_at TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
  expires_at TEXT, created_at TEXT, user_agent TEXT);
CREATE TABLE representatives (
  user_id TEXT PRIMARY KEY, referral_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  stripe_connect_account_id TEXT, stripe_connect_onboarded_at TEXT,
  bank_account_holder_name TEXT, bank_name TEXT, bank_account_last4 TEXT, bank_routing_last4 TEXT,
  payouts_enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE representative_commissions (
  id TEXT PRIMARY KEY, representative_id TEXT NOT NULL, service_provider_id TEXT NOT NULL,
  stripe_invoice_id TEXT NOT NULL UNIQUE, stripe_payment_intent_id TEXT,
  stripe_transfer_id TEXT, stripe_transfer_reversal_id TEXT,
  amount_cents INTEGER NOT NULL, platform_amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL, billing_period_start TEXT, billing_period_end TEXT, failed_reason TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  paid_at TEXT, reversed_at TEXT, release_at TEXT, available_at TEXT,
  canceled_at TEXT, canceled_reason TEXT, payout_id TEXT, hold_days INTEGER, payment_at TEXT,
  payment_period_id TEXT, dispute_id TEXT, frozen_at TEXT
);
CREATE TABLE representative_ledger_events (
  id TEXT PRIMARY KEY, action TEXT NOT NULL, representative_id TEXT, commission_id TEXT,
  payout_id TEXT, actor_id TEXT, detail TEXT, amount_cents INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT UNIQUE, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, plan TEXT,
  stripe_customer_id TEXT, stripe_subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'incomplete', current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'stripe', external_id TEXT, card_fingerprint TEXT,
  pending_plan TEXT, pending_plan_effective_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE subscription_payment_periods (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, source TEXT NOT NULL,
  external_subscription_id TEXT, external_payment_id TEXT NOT NULL UNIQUE,
  plan TEXT, amount_cents INTEGER NOT NULL DEFAULT 0,
  period_start TEXT, period_end TEXT, card_fingerprint TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE billing_events (
  id TEXT PRIMARY KEY, user_id TEXT, stripe_event_id TEXT UNIQUE,
  type TEXT NOT NULL, amount_cents INTEGER, payload TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT, type TEXT, payload TEXT, read_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE portal_tokens (
  id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, token_hash TEXT NOT NULL,
  expires_at TEXT, token_ciphertext TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE realtor_consult_requests (
  id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, homeowner_id TEXT NOT NULL,
  requested_at TEXT NOT NULL, note TEXT, interest TEXT, listing_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending', reminder_sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL,
  project_id TEXT, booking_id TEXT, last_message_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT
);
CREATE TABLE quotes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, pro_id TEXT NOT NULL,
  amount_cents INTEGER, status TEXT DEFAULT 'sent',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT
);
CREATE TABLE bookings (
  id TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, project_id TEXT,
  quick_job_id TEXT, junk_it_id TEXT, homeowner_id TEXT NOT NULL, pro_id TEXT NOT NULL,
  amount_cents INTEGER, scheduled_at TEXT, status TEXT NOT NULL DEFAULT 'confirmed',
  pro_marked_done_at TEXT, completed_at TEXT, cancel_reason TEXT,
  reminder_day_before_at TEXT, reminder_day_of_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE pro_profiles (
  user_id TEXT PRIMARY KEY, business_name TEXT, logo_key TEXT, service_area_zip TEXT,
  last_tax_rate_bp INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE documents (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, pro_id TEXT NOT NULL,
  customer_user_id TEXT, customer_name TEXT, customer_email TEXT, customer_phone TEXT,
  conversation_id TEXT, booking_id TEXT, project_id TEXT, number INTEGER,
  status TEXT NOT NULL DEFAULT 'draft', title TEXT, notes TEXT,
  due_days INTEGER NOT NULL DEFAULT 7, due_date TEXT,
  tax_rate_bp INTEGER NOT NULL DEFAULT 0, discount_type TEXT,
  discount_value INTEGER NOT NULL DEFAULT 0, subtotal_cents INTEGER NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0, tax_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0, public_token_hash TEXT,
  converted_from_id TEXT, converted_to_id TEXT, client_id TEXT, sent_at TEXT,
  payment_reported_at TEXT, paid_at TEXT, paid_via TEXT, last_reminded_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE document_items (
  id TEXT PRIMARY KEY, document_id TEXT NOT NULL, description TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1, unit_price_cents INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE junk_it_requests (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, pro_id TEXT, status TEXT NOT NULL DEFAULT 'active',
  expires_at TEXT, agreed_price_cents INTEGER, accepted_at TEXT, cancelled_at TEXT,
  completed_at TEXT, description TEXT, photo_keys TEXT DEFAULT '[]', address TEXT,
  lat REAL, lng REAL, access TEXT, stairs TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE junk_it_bids (
  id TEXT PRIMARY KEY, junk_it_id TEXT NOT NULL, pro_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL, availability TEXT, note TEXT, conversation_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  UNIQUE(junk_it_id, pro_id)
);
CREATE TABLE junk_it_offers (
  id TEXT PRIMARY KEY, junk_it_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  from_user_id TEXT NOT NULL, amount_cents INTEGER NOT NULL, kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
`

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  return { sqlite, db: d1(sqlite) }
}

function seedUser(sqlite: DatabaseSync, id: string, role: string, referredBy?: string) {
  sqlite.prepare(
    'INSERT INTO users (id, role, email, full_name, referred_by_representative_id) VALUES (?, ?, ?, ?, ?)',
  ).run(id, role, id + '@example.com', id, referredBy ?? null)
}

function seedSession(sqlite: DatabaseSync, id: string) {
  const hash = createHash('sha256').update('tok-' + id).digest('hex')
  sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('s-' + id, id, hash, '2030-01-01T00:00:00.000Z', new Date().toISOString())
}

const FUTURE = '2028-02-01T00:00:00.000Z'
const STRIPE_TEST = 'sk_' + 'test_p362fixture'

// ---- 1. Stripe: uncertainty never mints a second subscription ----

test('p362 billing: a failed Stripe state read fails closed instead of creating another subscription', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'pro-1', 'pro')
  seedSession(sqlite, 'pro-1')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status)
     VALUES ('row-1', 'pro-1', 'pro_monthly', 'cus_1', 'sub_old', 'incomplete')`,
  ).run()
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input: any, init: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET')
    calls.push(method + ' ' + url)
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json' },
    })
    if (method === 'GET' && url.includes('/subscriptions/sub_old')) {
      return json({ error: { message: 'Stripe is having a moment' } }, 500)
    }
    if (method === 'POST' && url.endsWith('/v1/prices')) return json({ id: 'price_1' })
    if (method === 'POST' && url.endsWith('/v1/subscriptions')) {
      return json({
        id: 'sub_new', status: 'incomplete',
        latest_invoice: { payment_intent: { ['client' + '_secret']: 'pi_secret_fixture' } },
      })
    }
    return json({ id: 'cus_1' })
  }
  try {
    const app = new Hono<{ Bindings: Env; Variables: Vars }>()
    app.route('/api', billingRouter)
    const env = {
      DB: db, WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: STRIPE_TEST,
      STRIPE_PUBLISHABLE_KEY: 'pk_' + 'test_p362fixture',
    } as unknown as Env
    const res = await app.fetch(new Request('http://t/api/billing/create-subscription', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-pro-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro_monthly' }),
    }), env)
    assert.equal(res.status, 502)
    assert.equal(calls.some((c) => c.startsWith('POST ') && c.endsWith('/v1/subscriptions')), false)
    const sub = sqlite.prepare('SELECT stripe_subscription_id FROM subscriptions WHERE user_id = ?').get('pro-1') as any
    assert.equal(sub.stripe_subscription_id, 'sub_old')
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

// ---- 2. Payment ledger: real errors throw; duplicates repair ----

test('p362 ledger: a non-duplicate insert error throws instead of reading as a duplicate', async () => {
  const { sqlite, db } = openDb()
  await assert.rejects(() => insertPaymentPeriodIfAbsent(db, {
    userId: null as unknown as string, source: 'apple',
    externalPaymentId: 'tx-bad', amountCents: 999,
  }))
  sqlite.close()
})

test('p362 ledger: a duplicate delivery repairs the membership and commission a half-landed payment missed', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'owner-hw', 'homeowner')
  await insertRepresentative(db, 'owner-hw', 'REPOWN01')
  seedUser(sqlite, 'pro-1', 'pro', 'owner-hw')
  // The first landing died right after the ledger insert: period row
  // exists, no membership, no commission.
  sqlite.prepare(
    `INSERT INTO subscription_payment_periods
       (id, user_id, source, external_subscription_id, external_payment_id, plan, amount_cents, period_start, period_end)
     VALUES ('per-1', 'pro-1', 'apple', 'orig-1', 'tx-1', 'pro_monthly', 999, '2028-01-01T00:00:00.000Z', ?)`,
  ).run(FUTURE)
  const env = { DB: db } as unknown as Env
  const res = await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-1', plan: 'pro_monthly', amountCents: 999,
    periodStart: '2028-01-01T00:00:00.000Z', periodEnd: FUTURE,
  })
  assert.equal(res.duplicate, true)
  const sub = await getSubscription(db, 'pro-1')
  assert.equal(sub.status, 'active')
  assert.equal(sub.current_period_end, FUTURE)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_commissions').get() as any).n, 1)
  // A third delivery changes nothing twice.
  await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-1', plan: 'pro_monthly', amountCents: 999,
    periodStart: '2028-01-01T00:00:00.000Z', periodEnd: FUTURE,
  })
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_commissions').get() as any).n, 1)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM subscriptions').get() as any).n, 1)
  sqlite.close()
})

test('p362 ledger: replaying an old duplicate never downgrades a later membership', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'pro-1', 'pro')
  sqlite.prepare(
    `INSERT INTO subscription_payment_periods
       (id, user_id, source, external_subscription_id, external_payment_id, plan, amount_cents, period_start, period_end)
     VALUES ('per-1', 'pro-1', 'apple', 'orig-1', 'tx-1', 'pro_monthly', 999, '2028-01-01T00:00:00.000Z', ?)`,
  ).run(FUTURE)
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end, cancel_at_period_end, source, external_id)
     VALUES ('row-1', 'pro-1', 'pro_annual', 'active', '2029-01-01T00:00:00.000Z', 1, 'apple', 'orig-1')`,
  ).run()
  const env = { DB: db } as unknown as Env
  await applyPaidPeriod(env, {
    userId: 'pro-1', source: 'apple', externalSubscriptionId: 'orig-1',
    externalPaymentId: 'tx-1', plan: 'pro_monthly', amountCents: 999,
    periodStart: '2028-01-01T00:00:00.000Z', periodEnd: FUTURE,
  })
  const sub = await getSubscription(db, 'pro-1')
  assert.equal(sub.plan, 'pro_annual')
  assert.equal(sub.current_period_end, '2029-01-01T00:00:00.000Z')
  assert.equal(sub.cancel_at_period_end, 1)
  sqlite.close()
})

// ---- 3. Out-of-order Apple / Stripe status events ----

const APPLE_CFG: AppleConfig = {
  bundleId: 'com.workinpros.app', roots: [], environment: null,
  proProductId: null, proAnnualProductId: null, realtorProductId: null,
}

test('p362 apple: an old EXPIRED or failure cannot cancel a later paid period', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'pro-1', 'pro')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end, source, external_id)
     VALUES ('row-1', 'pro-1', 'pro_monthly', 'active', '2028-03-01T00:00:00.000Z', 'apple', 'orig-1')`,
  ).run()
  const env = { DB: db } as unknown as Env
  const oldTxn = {
    originalTransactionId: 'orig-1', transactionId: 'tx-old',
    expiresDate: Date.UTC(2028, 1, 1),
  }
  await applyAppleEvent(env, 'EXPIRED', null, oldTxn, APPLE_CFG)
  assert.equal((await getSubscription(db, 'pro-1')).status, 'active')
  await applyAppleEvent(env, 'DID_FAIL_TO_RENEW', null, oldTxn, APPLE_CFG)
  const sub = await getSubscription(db, 'pro-1')
  assert.equal(sub.status, 'active')
  assert.equal(sub.current_period_end, '2028-03-01T00:00:00.000Z')
  // The same event for the CURRENT period still applies.
  await applyAppleEvent(env, 'EXPIRED', null, {
    originalTransactionId: 'orig-1', transactionId: 'tx-now', expiresDate: Date.UTC(2028, 2, 1),
  }, APPLE_CFG)
  assert.equal((await getSubscription(db, 'pro-1')).status, 'canceled')
  sqlite.close()
})

test('p362 apple: the renewal flag update touches only the flag, and only for the current period', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'pro-1', 'pro')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end, cancel_at_period_end, source, external_id)
     VALUES ('row-1', 'pro-1', 'pro_monthly', 'past_due', '2028-03-01T00:00:00.000Z', 0, 'apple', 'orig-1')`,
  ).run()
  assert.equal(await setMembershipCancelFlagByExternalId(db, 'apple', 'orig-1', 1, '2028-02-01T00:00:00.000Z'), false)
  assert.equal(await setMembershipCancelFlagByExternalId(db, 'apple', 'orig-1', 1, '2028-03-01T00:00:00.000Z'), true)
  const sub = await getSubscription(db, 'pro-1')
  assert.equal(sub.status, 'past_due')
  assert.equal(sub.cancel_at_period_end, 1)
  sqlite.close()
})

test('p362 stripe webhook: an out-of-order subscription event lands the CURRENT Stripe state, not the stale payload', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'pro-1', 'pro')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end)
     VALUES ('row-1', 'pro-1', 'pro_monthly', 'cus_1', 'sub_1', 'active', '2028-03-01T00:00:00.000Z')`,
  ).run()
  const secret = 'whsec_' + 'p362fixture'
  const payload = JSON.stringify({
    id: 'evt_old', type: 'customer.subscription.updated', livemode: false,
    data: { object: { id: 'sub_1', status: 'canceled', cancel_at_period_end: true, current_period_end: 1830297600 } },
  })
  const timestamp = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const raw = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(timestamp + '.' + payload))
  const signature = [...new Uint8Array(raw)].map((b) => b.toString(16).padStart(2, '0')).join('')
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    id: 'sub_1', status: 'active', customer: 'cus_1', cancel_at_period_end: false,
    current_period_end: Math.floor(Date.UTC(2028, 2, 1) / 1000),
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    const res = await billingRouter.request('/webhooks/stripe', {
      method: 'POST',
      headers: { 'Stripe-Signature': 't=' + timestamp + ',v1=' + signature, 'Content-Type': 'application/json' },
      body: payload,
    }, {
      DB: db, WORKER_ENV: 'local', STRIPE_SECRET_KEY: STRIPE_TEST,
      ['STRIPE_WEBHOOK_' + 'SECRET']: secret,
    } as any)
    assert.equal(res.status, 200)
    const sub = await getSubscription(db, 'pro-1')
    assert.equal(sub.status, 'active')
    assert.equal(sub.cancel_at_period_end, 0)
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

// ---- 4. Client Progress first-link race ----

test('p362 portal: only one first link can be inserted while a link is active', async () => {
  const { sqlite, db } = openDb()
  const first = await insertPortalTokenIfNoActive(db, 'tx-1', 'hash-a', 'cipher-a')
  assert.ok(first)
  const second = await insertPortalTokenIfNoActive(db, 'tx-1', 'hash-b', 'cipher-b')
  assert.equal(second, null)
  const rows = sqlite.prepare('SELECT token_hash FROM portal_tokens WHERE transaction_id = ?').all('tx-1') as any[]
  assert.deepEqual(rows.map((r) => r.token_hash), ['hash-a'])
  // An expired link does not block a fresh one.
  sqlite.prepare('UPDATE portal_tokens SET expires_at = ? WHERE transaction_id = ?')
    .run('2020-01-01T00:00:00.000Z', 'tx-1')
  assert.ok(await insertPortalTokenIfNoActive(db, 'tx-1', 'hash-c', 'cipher-c'))
  sqlite.close()
})

// ---- 5. Realtor Requests duplicate race ----

test('p362 requests: a second open request for the same pair inserts nothing', async () => {
  const { sqlite, db } = openDb()
  const a = await createRealtorConsultRequest(db, {
    realtor_id: 'r-1', homeowner_id: 'h-1',
    requested_at: new Date().toISOString(), interest: 'buy',
  })
  assert.ok(a)
  const b = await createRealtorConsultRequest(db, {
    realtor_id: 'r-1', homeowner_id: 'h-1',
    requested_at: new Date().toISOString(), interest: 'sell',
  })
  assert.equal(b, null)
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM realtor_consult_requests').get() as any).n, 1)
  // A resolved request frees the pair again.
  sqlite.prepare("UPDATE realtor_consult_requests SET status = 'declined'").run()
  assert.ok(await createRealtorConsultRequest(db, {
    realtor_id: 'r-1', homeowner_id: 'h-1',
    requested_at: new Date().toISOString(), interest: 'sell',
  }))
  sqlite.close()
})

// ---- 6. Document linkage ----

test('p362 documents: foreign customer/booking links are refused, real and outside customers still work', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'pro-1', 'pro')
  seedUser(sqlite, 'pro-2', 'pro')
  seedUser(sqlite, 'home-1', 'homeowner')
  seedUser(sqlite, 'home-2', 'homeowner')
  seedSession(sqlite, 'pro-1')
  sqlite.prepare('INSERT INTO pro_profiles (user_id, business_name) VALUES (?, ?)').run('pro-1', 'Pro One')
  // pro-1 really works with home-1; home-2 and booking bk-2 belong to pro-2.
  sqlite.prepare(
    `INSERT INTO bookings (id, source_type, homeowner_id, pro_id) VALUES ('bk-1', 'quote', 'home-1', 'pro-1'),
     ('bk-2', 'quote', 'home-2', 'pro-2')`,
  ).run()
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.route('/api', documentsRouter)
  const env = { DB: db } as unknown as Env
  const post = (body: unknown) => app.fetch(new Request('http://t/api/documents', {
    method: 'POST',
    headers: { authorization: 'Bearer tok-pro-1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), env)

  assert.equal((await post({ kind: 'invoice', customer_user_id: 'home-2' })).status, 404)
  assert.equal((await post({ kind: 'invoice', booking_id: 'bk-2' })).status, 404)
  assert.equal((await post({ kind: 'invoice', customer_user_id: 'home-1', booking_id: 'bk-2' })).status, 404)
  const real = await post({ kind: 'invoice', booking_id: 'bk-1' })
  assert.equal(real.status, 201)
  assert.equal(((await real.json()) as any).document.customer_user_id, 'home-1')
  const outside = await post({ kind: 'estimate', customer_name: 'Outside Person', customer_email: 'o@example.com' })
  assert.equal(outside.status, 201)
  // Retargeting a draft at a stranger by PATCH is refused too.
  const draftId = ((await outside.json()) as any).document.id
  const patch = await app.fetch(new Request('http://t/api/documents/' + draftId, {
    method: 'PATCH',
    headers: { authorization: 'Bearer tok-pro-1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ customer_user_id: 'home-2' }),
  }), env)
  assert.equal(patch.status, 404)
  sqlite.close()
})

// ---- 7. Junk It ----

test('p362 junk it: a closed bid or a closed request can never be revised back to life', async () => {
  const { sqlite, db } = openDb()
  const future = new Date(Date.now() + 86_400_000).toISOString()
  sqlite.prepare(
    `INSERT INTO junk_it_requests (id, owner_id, status, expires_at) VALUES
     ('j-1', 'h-1', 'accepted', ?), ('j-2', 'h-1', 'active', ?)`,
  ).run(future, future)
  sqlite.prepare(
    `INSERT INTO junk_it_bids (id, junk_it_id, pro_id, amount_cents, status) VALUES
     ('b-1', 'j-1', 'pro-1', 10000, 'closed'), ('b-2', 'j-2', 'pro-1', 10000, 'active')`,
  ).run()
  const dead = await upsertJunkItBid(db, {
    junk_it_id: 'j-1', pro_id: 'pro-1', amount_cents: 5000,
    availability: 'today', note: '', conversation_id: null,
  })
  assert.equal(dead, null)
  const row = sqlite.prepare('SELECT status, amount_cents FROM junk_it_bids WHERE id = ?').get('b-1') as any
  assert.equal(row.status, 'closed')
  assert.equal(row.amount_cents, 10000)
  // A live revision still works; a brand-new bid on the accepted job does not.
  const live = await upsertJunkItBid(db, {
    junk_it_id: 'j-2', pro_id: 'pro-1', amount_cents: 9000,
    availability: 'today', note: '', conversation_id: null,
  })
  assert.equal(live?.bid.amount_cents, 9000)
  assert.equal(await upsertJunkItBid(db, {
    junk_it_id: 'j-1', pro_id: 'pro-9', amount_cents: 5000,
    availability: 'today', note: '', conversation_id: null,
  }), null)
  sqlite.close()
})

test('p362 junk it: choosing a bid claims only the price that was read, and an answered offer claims nothing', async () => {
  const { sqlite, db } = openDb()
  const future = new Date(Date.now() + 86_400_000).toISOString()
  sqlite.prepare(
    `INSERT INTO junk_it_requests (id, owner_id, status, expires_at) VALUES
     ('j-1', 'h-1', 'active', ?), ('j-2', 'h-1', 'active', ?)`,
  ).run(future, future)
  sqlite.prepare(
    "INSERT INTO junk_it_bids (id, junk_it_id, pro_id, amount_cents, status) VALUES ('b-1', 'j-1', 'pro-1', 12000, 'active')",
  ).run()
  // The homeowner read $100; the pro revised to $120 before the claim.
  assert.equal(await acceptJunkItTx(db, 'j-1', 'pro-1', 10000, new Date().toISOString(),
    { expectedBidAmountCents: 10000 }), null)
  assert.ok(await acceptJunkItTx(db, 'j-1', 'pro-1', 12000, new Date().toISOString(),
    { expectedBidAmountCents: 12000 }))
  sqlite.prepare(
    `INSERT INTO junk_it_offers (id, junk_it_id, conversation_id, from_user_id, amount_cents, kind, status)
     VALUES ('o-1', 'j-2', 'c-1', 'pro-1', 8000, 'counter', 'declined')`,
  ).run()
  assert.equal(await acceptJunkItTx(db, 'j-2', 'pro-1', 8000, new Date().toISOString(),
    { pendingOfferId: 'o-1' }), null)
  sqlite.close()
})

test('p362 junk it: auto-closing a Junk It booking completes its request too', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare(
    "INSERT INTO junk_it_requests (id, owner_id, pro_id, status) VALUES ('j-1', 'h-1', 'pro-1', 'accepted')",
  ).run()
  sqlite.prepare(
    `INSERT INTO bookings (id, source_type, junk_it_id, homeowner_id, pro_id, status)
     VALUES ('bk-1', 'junk_it', 'j-1', 'h-1', 'pro-1', 'confirmed')`,
  ).run()
  const booking = sqlite.prepare('SELECT * FROM bookings WHERE id = ?').get('bk-1') as any
  // p449 (audit 110/116, Gabriel's rule): a job NOBODY marked done never
  // finishes itself -- the unmarked booking stays put and so does its
  // Junk It request.
  assert.equal(await completeBookingAutomatically(db, booking), false)
  let row = sqlite.prepare('SELECT status, completed_at FROM junk_it_requests WHERE id = ?').get('j-1') as any
  assert.equal(row.status, 'accepted')
  // Once the pro has marked it done, the auto-close path completes the
  // booking and its Junk It request together (the p362 agreement).
  sqlite.prepare("UPDATE bookings SET pro_marked_done_at = '2026-12-01T00:00:00.000Z' WHERE id = 'bk-1'").run()
  const marked = sqlite.prepare('SELECT * FROM bookings WHERE id = ?').get('bk-1') as any
  assert.equal(await completeBookingAutomatically(db, marked), true)
  row = sqlite.prepare('SELECT status, completed_at FROM junk_it_requests WHERE id = ?').get('j-1') as any
  assert.equal(row.status, 'completed')
  assert.ok(row.completed_at)
  sqlite.close()
})

// ---- 8. External timeouts ----

test('p362 fetchWithTimeout aborts a hung upstream and passes a fast one through', async () => {
  const original = globalThis.fetch
  globalThis.fetch = ((_input: any, init: any) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')))
  })) as any
  try {
    await assert.rejects(() => fetchWithTimeout('https://example.com/slow', undefined, 20))
    globalThis.fetch = (async () => new Response('ok', { status: 200 })) as any
    const res = await fetchWithTimeout('https://example.com/fast', undefined, 1000)
    assert.equal(res.status, 200)
  } finally {
    globalThis.fetch = original
  }
})
