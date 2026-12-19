// Google Play pay-at-signup claims: a client-submitted Google purchase
// may only open or activate an account while its paid period is still
// live, and one purchase token (one subscription chain) may only ever
// belong to one WorkinPros account row. The mirror of the p368 Apple
// rules in appleSignupClaim.test.ts, driven through the real routes
// (POST /complete-signup) against in-memory SQLite using the local dev
// bridge fields the backend accepts outside live/production. The
// production path verifies the purchase token with Google's Play
// Developer API and lands through the same resolveGoogleTransaction
// checks after Google answers.
import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { hashToken } from './auth/session'
import { authRouter } from './routes/auth'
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
const HOLD_TOKEN = '11111111-2222-4333-8444-555555555555'

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  return { sqlite, db: d1(sqlite) }
}

function envFor(db: unknown) {
  return {
    WORKER_ENV: 'local',
    DB: db,
    GOOGLE_PLAY_PACKAGE_NAME: 'com.workinpros.app',
    GOOGLE_PRO_PRODUCT_ID: 'com.workinpros.app.pro.monthly',
    GOOGLE_PRO_ANNUAL_PRODUCT_ID: 'com.workinpros.app.pro.annual',
    GOOGLE_REALTOR_PRODUCT_ID: REALTOR_PRODUCT,
  } as any
}

let ipSeq = 100
function nextIp() {
  ipSeq += 1
  return '203.0.113.' + String(ipSeq)
}

/** Decoded Google purchase fields (the local dev bridge shape). */
function googlePurchase(over: Record<string, unknown> = {}) {
  const now = Date.now()
  return {
    productId: REALTOR_PRODUCT,
    purchaseToken: 'token-fresh-1',
    orderId: 'GPA.1111-2222-3333-44444',
    purchaseTimeMs: now - DAY,
    expiryTimeMs: now + 364 * DAY,
    obfuscatedAccountId: HOLD_TOKEN,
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
    new Date().toISOString(), future, HOLD_TOKEN,
  )
}

async function completeSignup(db: unknown, plainToken: string, purchase: unknown) {
  const body: Record<string, unknown> = { google_purchase: purchase }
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

test('google signup: an expired Google subscription cannot create a signup account', async () => {
  const { sqlite, db } = openDb()
  await heldSignup(sqlite, 'gexpired@example.com', 'gtok-expired')
  const now = Date.now()
  const res = await completeSignup(db, 'gtok-expired', googlePurchase({
    purchaseToken: 'token-old',
    orderId: 'GPA.old',
    purchaseTimeMs: now - 11 * DAY,
    expiryTimeMs: now - 10 * DAY,
  }))
  assert.equal(res.status, 400)
  assert.match(String(res.json.error), /has ended/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM pending_signups'), 1)

  // No period end at all is not proof of a live subscription either.
  await heldSignup(sqlite, 'gnoend@example.com', 'gtok-noend')
  const noEnd = googlePurchase({ purchaseToken: 'token-noend', orderId: 'GPA.noend' })
  delete (noEnd as any).expiryTimeMs
  const res2 = await completeSignup(db, 'gtok-noend', noEnd)
  assert.equal(res2.status, 400)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users'), 0)
  sqlite.close()
})

test('google signup: a purchase made for a different held signup is refused', async () => {
  const { sqlite, db } = openDb()
  await heldSignup(sqlite, 'ghold@example.com', 'gtok-hold')
  const res = await completeSignup(db, 'gtok-hold', googlePurchase({
    obfuscatedAccountId: '99999999-8888-4777-8666-555555555555',
  }))
  assert.equal(res.status, 400)
  assert.match(String(res.json.error), /different signup/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users'), 0)
  sqlite.close()
})

test('google signup: a purchase token tied to another account cannot create a new one', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'realtor-real', 'realtor', 'greal@example.com')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end, source, external_id)
     VALUES ('gsub-real', 'realtor-real', 'realtor_monthly', 'active', ?, 'google', 'token-real')`,
  ).run(new Date(Date.now() + 300 * DAY).toISOString())

  await heldSignup(sqlite, 'gsecond@example.com', 'gtok-second')
  const res = await completeSignup(db, 'gtok-second', googlePurchase({
    purchaseToken: 'token-real',
    orderId: 'GPA.renewal-later',
  }))
  assert.equal(res.status, 409)
  assert.match(String(res.json.error), /another WorkinPros account/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users WHERE email = ?', 'gsecond@example.com'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 0)

  // Ledger-only tie: the owner later paid on another rail, so the
  // membership row no longer names Google — the ledger still does.
  seedUser(sqlite, 'realtor-switched', 'realtor', 'gswitched@example.com')
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, source, external_id)
     VALUES ('gsub-sw', 'realtor-switched', 'realtor_monthly', 'active', 'stripe', 'sub_stripe_1')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO subscription_payment_periods
       (id, user_id, source, external_subscription_id, external_payment_id, plan, amount_cents)
     VALUES ('gper-sw', 'realtor-switched', 'google', 'token-switched', 'GPA.switched-1', 'realtor_monthly', 2499)`,
  ).run()
  await heldSignup(sqlite, 'gthird@example.com', 'gtok-third')
  const res2 = await completeSignup(db, 'gtok-third', googlePurchase({
    purchaseToken: 'token-switched',
    orderId: 'GPA.switched-2',
  }))
  assert.equal(res2.status, 409)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users WHERE email = ?', 'gthird@example.com'), 0)
  sqlite.close()
})

test('google signup: a fresh valid purchase creates the account, and a replay creates nothing twice', async () => {
  const { sqlite, db } = openDb()
  await heldSignup(sqlite, 'gfresh@example.com', 'gtok-fresh')
  const purchase = googlePurchase()
  const res = await completeSignup(db, 'gtok-fresh', purchase)
  assert.equal(res.status, 201, JSON.stringify(res.json))
  assert.equal(res.json.user.email, 'gfresh@example.com')
  const sub = sqlite.prepare('SELECT * FROM subscriptions').get() as any
  assert.equal(sub.status, 'active')
  assert.equal(sub.source, 'google')
  assert.equal(sub.external_id, 'token-fresh-1')
  assert.ok(String(sub.current_period_end) > new Date().toISOString())
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 1)

  const replay = await completeSignup(db, 'gtok-fresh', purchase)
  assert.notEqual(replay.status, 201)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM users'), 1)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions'), 1)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 1)
  sqlite.close()
})

test('google signup: a test (license) purchase activates with zero commission and zero payment history', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'grep-1', 'homeowner', 'grep@example.com')
  sqlite.prepare(
    "INSERT INTO representatives (user_id, referral_code, status) VALUES ('grep-1', 'REPGOOG1', 'active')",
  ).run()
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, referred_by_representative_id)
     VALUES ('pro-testbuy', 'pro', 'testbuy@example.com', 'Test Buyer', 'grep-1')`,
  ).run()
  const now = Date.now()
  const res = await applyPaidPeriod(envFor(db), {
    userId: 'pro-testbuy',
    source: 'google',
    externalSubscriptionId: 'token-testbuy',
    externalPaymentId: 'GPA.testbuy-1',
    plan: 'pro_monthly',
    amountCents: 999,
    periodStart: new Date(now).toISOString(),
    periodEnd: new Date(now + 30 * DAY).toISOString(),
    environment: 'Sandbox',
  })
  assert.equal(res.duplicate, false)
  assert.equal(res.commission.created, false)
  assert.equal(res.commission.reason, 'sandbox_environment')
  const sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('pro-testbuy') as any
  assert.equal(sub.status, 'active')
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM representative_commissions'), 0)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM billing_events'), 0)
  sqlite.close()
})
