// p368 (Dec 14, 2026): a client-submitted Apple purchase may only open or
// activate an account while its paid period is still live, and one Apple
// original subscription may only ever belong to one WorkinPros account row.
//
// The confirmed bug: a TestFlight Realtor signup was handed an OLD sandbox
// subscription by Apple (a later renewal transaction, already expired, its
// original subscription already tied to an existing Realtor row). The
// signup gate checked the signature, the role plan, and whether that exact
// transaction id had been seen — never the period end, never the original
// subscription's owner — so a new account was created on an expired
// purchase that belonged to somebody else.
//
// These tests drive the real routes (POST /complete-signup and
// POST /billing/apple-verify) against in-memory SQLite, using the local
// dev bridge fields the backend accepts outside live/production. The JWS
// path lands through the same resolveAppleTransaction checks after the
// signature is verified. "Same account" is the same users row id: portals
// are separate rows per role, and an Apple plan only matches one role, so a
// sibling portal is never the owner of a paid subscription.
import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { hashToken } from './auth/session'
import { authRouter } from './routes/auth'
import { billingRouter } from './routes/billing'
import { applyPaidPeriod } from './services/subscriptionEvents'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const make = (args: SQLInputValue[]) => ({
        async run() {
          const r = sqlite.prepare(sql).run(...args)
          return { meta: { changes: Number(r.changes ?? 0) } }
        },
        async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
        async all<T>() { return { results: sqlite.prepare(sql).all(...args) as T[] } },
      })
      return { bind: (...args: SQLInputValue[]) => make(args), ...make([]) }
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const results = []
      for (const stmt of stmts) results.push(await stmt.run())
      return results
    },
  }
}

const SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL,
  password_hash TEXT, password_salt TEXT, full_name TEXT, phone TEXT,
  address TEXT, lat REAL, lng REAL, status TEXT NOT NULL DEFAULT 'active',
  email_verified_at TEXT, auth_provider TEXT, avatar_key TEXT,
  twofa_enabled INTEGER NOT NULL DEFAULT 0,
  pro_signup_payment_required INTEGER NOT NULL DEFAULT 0,
  referred_by_representative_id TEXT, deleted_at TEXT,
  terms_accepted_at TEXT, terms_version TEXT, age_18_attested_at TEXT,
  privacy_accepted_at TEXT, privacy_version TEXT, authorized_attested_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT
);
CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY);
CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, visibility_chosen_at TEXT);
CREATE TABLE representatives (
  user_id TEXT PRIMARY KEY, referral_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT
);
CREATE TABLE representative_commissions (
  id TEXT PRIMARY KEY, stripe_invoice_id TEXT UNIQUE
);
CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL, user_agent TEXT, ip TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE signup_codes (
  id TEXT PRIMARY KEY, email TEXT NOT NULL, code_hash TEXT, token_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, verified_at TEXT, consumed_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE pending_signups (
  id TEXT PRIMARY KEY, email TEXT NOT NULL, token_hash TEXT, role TEXT,
  full_name TEXT, phone TEXT, password_hash TEXT, password_salt TEXT,
  address TEXT, lat REAL, lng REAL, referral_code TEXT, representative_code TEXT,
  created_at TEXT, expires_at TEXT, apple_link_token TEXT,
  attested_authorized INTEGER NOT NULL DEFAULT 0, legal_version TEXT,
  recovery_token_hash TEXT, recovery_expires_at TEXT,
  stripe_checkout_session_id TEXT, requested_plan TEXT, origin TEXT, auth_provider TEXT, apple_sub TEXT, avatar_key TEXT, profile_json TEXT, source_user_id TEXT, completion_claim TEXT, completion_claim_expires_at TEXT, created_user_id TEXT
);
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, plan TEXT,
  stripe_customer_id TEXT, stripe_subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'incomplete', current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'stripe', external_id TEXT, card_fingerprint TEXT,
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
CREATE TABLE security_events (
  id TEXT PRIMARY KEY, kind TEXT, ip TEXT, email TEXT, user_id TEXT,
  path TEXT, detail TEXT
);
`

const DAY = 86_400_000
const REALTOR_PRODUCT = 'com.workinpros.app.realtor.annual'

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  return { sqlite, db: d1(sqlite) }
}

function envFor(db: unknown) {
  return {
    WORKER_ENV: 'local',
    DB: db,
    APPLE_BUNDLE_ID: 'com.workinpros.app',
    APPLE_PRO_PRODUCT_ID: 'com.workinpros.app.pro.monthly',
    APPLE_PRO_ANNUAL_PRODUCT_ID: 'com.workinpros.app.pro.annual',
    APPLE_REALTOR_PRODUCT_ID: REALTOR_PRODUCT,
  } as any
}

let ipSeq = 0
function nextIp() {
  ipSeq += 1
  return '203.0.113.' + String(ipSeq)
}

/** Decoded Apple purchase fields (the local dev bridge shape). */
function applePurchase(over: Record<string, unknown> = {}) {
  const now = Date.now()
  return {
    productId: REALTOR_PRODUCT,
    transactionId: 'tx-fresh-1',
    originalTransactionId: 'orig-fresh-1',
    priceMilliunits: 24990,
    purchaseDateMs: now - DAY,
    expiresDateMs: now + 364 * DAY,
    ...over,
  }
}

async function heldSignup(
  sqlite: DatabaseSync, email: string, plainToken: string, role = 'realtor',
) {
  const tokenHash = await hashToken(plainToken)
  const future = new Date(Date.now() + DAY).toISOString()
  sqlite.prepare(
    `INSERT INTO signup_codes (id, email, code_hash, token_hash, verified_at, expires_at)
     VALUES (?, ?, 'code', ?, ?, ?)`,
  ).run('code-' + email, email, tokenHash, new Date().toISOString(), future)
  sqlite.prepare(
    `INSERT INTO pending_signups
       (id, email, token_hash, role, full_name, phone, password_hash, password_salt,
        created_at, expires_at, apple_link_token, attested_authorized, legal_version)
     VALUES (?, ?, ?, ?, 'New Person', '4015550100', 'hash', 'salt', ?, ?, ?, 1, '2026-12-14')`,
  ).run(
    'pending-' + email, email, tokenHash, role,
    new Date().toISOString(), future, '11111111-2222-4333-8444-555555555555',
  )
}

async function completeSignup(db: unknown, plainToken: string, purchase: unknown) {
  const body: Record<string, unknown> = { apple_transaction: purchase }
  body['signup_' + 'token'] = plainToken
  const res = await authRouter.request('/complete-signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': nextIp() },
    body: JSON.stringify(body),
  }, envFor(db))
  return { status: res.status, json: await res.json() as any }
}

function count(sqlite: DatabaseSync, sql: string, ...args: SQLInputValue[]): number {
  return (sqlite.prepare(sql).get(...args) as { n: number }).n
}

function seedUser(sqlite: DatabaseSync, id: string, role: string, email: string) {
  sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)')
    .run(id, role, email, 'Person ' + id)
}

async function signedInVerify(
  sqlite: DatabaseSync, db: unknown, userId: string, purchase: unknown,
) {
  const plain = 'session-for-' + userId
  sqlite.prepare(
    'INSERT OR IGNORE INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
  ).run('sess-' + userId, userId, await hashToken(plain), new Date(Date.now() + 6 * DAY).toISOString())
  const res = await billingRouter.request('/billing/apple-verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': nextIp(),
      Authorization: 'Bearer ' + plain,
    },
    body: JSON.stringify({ apple_transaction: purchase }),
  }, envFor(db))
  return { status: res.status, json: await res.json() as any }
}

test('p368: an expired Apple subscription cannot create a signup account', async () => {
  const { sqlite, db } = openDb()
  await heldSignup(sqlite, 'expired@example.com', 'tok-expired')
  const now = Date.now()
  // The Dec 14 shape: a renewal whose paid period already ended.
  const res = await completeSignup(db, 'tok-expired', applePurchase({
    transactionId: 'tx-renewal-old',
    originalTransactionId: 'orig-old',
    purchaseDateMs: now - 11 * DAY,
    expiresDateMs: now - 10 * DAY,
  }))
  assert.equal(res.status, 400)
  assert.match(String(res.json.error), /has ended/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 0)
  // The held signup survives, so paying again can still finish it.
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM pending_signups'), 1)

  // No period end at all is not proof of a live subscription either
  // (the membership gate treats a missing end as still valid).
  await heldSignup(sqlite, 'noend@example.com', 'tok-noend')
  const noEnd = applePurchase({ transactionId: 'tx-noend', originalTransactionId: 'orig-noend' })
  delete (noEnd as any).expiresDateMs
  const res2 = await completeSignup(db, 'tok-noend', noEnd)
  assert.equal(res2.status, 400)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users'), 0)
  sqlite.close()
})

test('p368: an Apple original subscription tied to another account cannot create a new one', async () => {
  const { sqlite, db } = openDb()
  // Existing Realtor whose membership row carries the Apple original id.
  // No ledger row: the real Dec 14 row landed before the ledger write,
  // and the presented transaction is a LATER renewal never seen before.
  seedUser(sqlite, 'realtor-real', 'realtor', 'real@example.com')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end, source, external_id)
     VALUES ('sub-real', 'realtor-real', 'realtor_monthly', 'active', ?, 'apple', 'orig-real')`,
  ).run(new Date(Date.now() + 300 * DAY).toISOString())

  await heldSignup(sqlite, 'second@example.com', 'tok-second')
  const res = await completeSignup(db, 'tok-second', applePurchase({
    transactionId: 'tx-renewal-later',
    originalTransactionId: 'orig-real',
  }))
  assert.equal(res.status, 409)
  assert.match(String(res.json.error), /another WorkinPros account/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users WHERE email = ?', 'second@example.com'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 0)

  // Ledger-only tie: the owner later paid on another rail, so the
  // membership row no longer names Apple — the payment ledger still does.
  seedUser(sqlite, 'realtor-switched', 'realtor', 'switched@example.com')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, source, external_id)
     VALUES ('sub-sw', 'realtor-switched', 'realtor_monthly', 'active', 'stripe', 'sub_stripe_1')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO subscription_payment_periods
       (id, user_id, source, external_subscription_id, external_payment_id, plan, amount_cents)
     VALUES ('per-sw', 'realtor-switched', 'apple', 'orig-switched', 'tx-switched-1', 'realtor_monthly', 2499)`,
  ).run()
  await heldSignup(sqlite, 'third@example.com', 'tok-third')
  const res2 = await completeSignup(db, 'tok-third', applePurchase({
    transactionId: 'tx-switched-2',
    originalTransactionId: 'orig-switched',
  }))
  assert.equal(res2.status, 409)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users WHERE email = ?', 'third@example.com'), 0)
  sqlite.close()
})

test('p368: a fresh valid Apple purchase still creates the account, and a replay creates nothing twice', async () => {
  const { sqlite, db } = openDb()
  await heldSignup(sqlite, 'fresh@example.com', 'tok-fresh')
  const purchase = applePurchase()
  const res = await completeSignup(db, 'tok-fresh', purchase)
  assert.equal(res.status, 201, JSON.stringify(res.json))
  assert.equal(res.json.user.email, 'fresh@example.com')
  const sub = sqlite.prepare('SELECT * FROM subscriptions').get() as any
  assert.equal(sub.status, 'active')
  assert.equal(sub.source, 'apple')
  assert.equal(sub.external_id, 'orig-fresh-1')
  assert.ok(String(sub.current_period_end) > new Date().toISOString())
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 1)

  // The same completion sent again (lost response, double tap): the held
  // signup is gone, so nothing is created or landed a second time.
  const replay = await completeSignup(db, 'tok-fresh', purchase)
  assert.notEqual(replay.status, 201)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users'), 1)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions'), 1)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 1)
  sqlite.close()
})

test('p368: signed-in apple-verify refuses expired and other-account purchases, keeps same-account restore', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'realtor-owner', 'realtor', 'owner@example.com')
  seedUser(sqlite, 'realtor-other', 'realtor', 'other@example.com')
  // Sibling portal of the owner (same email, different row and role):
  // never the owner of the Realtor subscription.
  seedUser(sqlite, 'pro-sibling', 'pro', 'owner@example.com')
  const now = Date.now()

  // Expired: no activation.
  const expired = await signedInVerify(sqlite, db, 'realtor-other', applePurchase({
    transactionId: 'tx-exp', originalTransactionId: 'orig-exp',
    purchaseDateMs: now - 400 * DAY, expiresDateMs: now - DAY,
  }))
  assert.equal(expired.status, 400)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions'), 0)

  // The owner lands a fresh purchase.
  const fresh = applePurchase({ transactionId: 'tx-owner-1', originalTransactionId: 'orig-owner' })
  const landed = await signedInVerify(sqlite, db, 'realtor-owner', fresh)
  assert.equal(landed.status, 200, JSON.stringify(landed.json))
  assert.equal(landed.json.duplicate, false)

  // A different account presenting a later renewal of the same original
  // subscription is refused and stays unsubscribed.
  const stolen = await signedInVerify(sqlite, db, 'realtor-other', applePurchase({
    transactionId: 'tx-owner-2', originalTransactionId: 'orig-owner',
  }))
  assert.equal(stolen.status, 409)
  assert.match(String(stolen.json.error), /another WorkinPros account/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?', 'realtor-other'), 0)

  // The owner's same-email sibling portal is a different account row, so
  // it is not the owner either.
  const sibling = await signedInVerify(sqlite, db, 'pro-sibling', applePurchase({
    transactionId: 'tx-owner-sibling', originalTransactionId: 'orig-owner',
  }))
  assert.equal(sibling.status, 409)

  // The pre-p368 bug left production with the same original id on a
  // second row. The real owner must still be able to restore before any
  // cleanup is approved — being an owner is what passes, not being the
  // only row naming the subscription.
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, source, external_id)
     VALUES ('sub-bogus', 'realtor-other', 'realtor_monthly', 'active', 'apple', 'orig-owner')`,
  ).run()

  // Same-account Restore of the same transaction: idempotent duplicate.
  const restore = await signedInVerify(sqlite, db, 'realtor-owner', fresh)
  assert.equal(restore.status, 200, JSON.stringify(restore.json))
  assert.equal(restore.json.duplicate, true)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 1)

  // Same-account later renewal still lands.
  const renewal = await signedInVerify(sqlite, db, 'realtor-owner', applePurchase({
    transactionId: 'tx-owner-3', originalTransactionId: 'orig-owner',
    purchaseDateMs: now + 364 * DAY, expiresDateMs: now + 729 * DAY,
  }))
  assert.equal(renewal.status, 200, JSON.stringify(renewal.json))
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 2)
  sqlite.close()
})

test('p368: a sandbox Apple period activates with zero commission and zero payment history', async () => {
  const { sqlite, db } = openDb()
  // A referred Pro with an active affiliate: the one shape that WOULD earn
  // a commission and a history row on a real payment.
  seedUser(sqlite, 'rep-1', 'homeowner', 'rep@example.com')
  sqlite.prepare(
    "INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep-1', 'REP368', 'active')",
  ).run()
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, referred_by_representative_id)
     VALUES ('pro-sandbox', 'pro', 'sandbox@example.com', 'Sandbox Pro', 'rep-1')`,
  ).run()
  const now = Date.now()
  const res = await applyPaidPeriod(envFor(db), {
    userId: 'pro-sandbox',
    source: 'apple',
    externalSubscriptionId: 'orig-sandbox',
    externalPaymentId: 'tx-sandbox-1',
    plan: 'pro_monthly',
    amountCents: 999,
    periodStart: new Date(now).toISOString(),
    periodEnd: new Date(now + 30 * DAY).toISOString(),
    environment: 'Sandbox',
  })
  assert.equal(res.duplicate, false)
  assert.equal(res.commission.created, false)
  assert.equal(res.commission.reason, 'sandbox_environment')
  const sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('pro-sandbox') as any
  assert.equal(sub.status, 'active')
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM representative_commissions'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM billing_events'), 0)
  sqlite.close()
})
