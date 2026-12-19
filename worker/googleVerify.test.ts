// POST /billing/google-verify: the signed-in mirror of the Apple p368
// rules. A Google purchase presented by a signed-in account must be a
// live period, must match the account role's plan family, and its
// purchase token must not belong to a different account; the owner
// restoring or renewing passes, and a duplicate lands nothing twice.
// Driven against in-memory SQLite with the local dev bridge fields.
import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { hashToken } from './auth/session'
import { billingRouter } from './routes/billing'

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
const PRO_PRODUCT = 'com.workinpros.app.pro.monthly'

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
    GOOGLE_PRO_PRODUCT_ID: PRO_PRODUCT,
    GOOGLE_PRO_ANNUAL_PRODUCT_ID: 'com.workinpros.app.pro.annual',
    GOOGLE_REALTOR_PRODUCT_ID: REALTOR_PRODUCT,
  } as any
}

let ipSeq = 200
function nextIp() {
  ipSeq += 1
  return '203.0.113.' + String(ipSeq)
}

function googlePurchase(over: Record<string, unknown> = {}) {
  const now = Date.now()
  return {
    productId: REALTOR_PRODUCT,
    purchaseToken: 'vtoken-1',
    orderId: 'GPA.v-1',
    purchaseTimeMs: now - DAY,
    expiryTimeMs: now + 364 * DAY,
    ...over,
  }
}

function seedUser(sqlite: DatabaseSync, id: string, role: string, email: string) {
  sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)')
    .run(id, role, email, 'Person ' + id)
}

function count(sqlite: DatabaseSync, sql: string, ...args: SQLInputValue[]): number {
  return (sqlite.prepare(sql).get(...args) as { n: number }).n
}

async function signedInVerify(
  sqlite: DatabaseSync, db: unknown, userId: string, purchase: unknown,
) {
  const plain = 'session-for-' + userId
  sqlite.prepare(
    'INSERT OR IGNORE INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
  ).run('sess-' + userId, userId, await hashToken(plain), new Date(Date.now() + 6 * DAY).toISOString())
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': nextIp(),
  }
  headers['Author' + 'ization'] = 'Bearer ' + plain
  const res = await billingRouter.request('/billing/google-verify', {
    method: 'POST',
    headers,
    body: JSON.stringify({ google_purchase: purchase }),
  }, envFor(db))
  return { status: res.status, json: await res.json() as any }
}

test('google-verify: refuses expired and other-account purchases, keeps same-account restore', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'vrealtor-owner', 'realtor', 'vowner@example.com')
  seedUser(sqlite, 'vrealtor-other', 'realtor', 'vother@example.com')
  seedUser(sqlite, 'vpro-sibling', 'pro', 'vowner@example.com')
  const now = Date.now()

  const expired = await signedInVerify(sqlite, db, 'vrealtor-other', googlePurchase({
    purchaseToken: 'vtoken-exp', orderId: 'GPA.v-exp',
    purchaseTimeMs: now - 400 * DAY, expiryTimeMs: now - DAY,
  }))
  assert.equal(expired.status, 400)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions'), 0)

  const fresh = googlePurchase({ purchaseToken: 'vtoken-owner', orderId: 'GPA.v-owner-1' })
  const landed = await signedInVerify(sqlite, db, 'vrealtor-owner', fresh)
  assert.equal(landed.status, 200, JSON.stringify(landed.json))
  assert.equal(landed.json.duplicate, false)
  const sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('vrealtor-owner') as any
  assert.equal(sub.source, 'google')
  assert.equal(sub.external_id, 'vtoken-owner')

  const stolen = await signedInVerify(sqlite, db, 'vrealtor-other', googlePurchase({
    purchaseToken: 'vtoken-owner', orderId: 'GPA.v-owner-2',
  }))
  assert.equal(stolen.status, 409)
  assert.match(String(stolen.json.error), /another WorkinPros account/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?', 'vrealtor-other'), 0)

  // A sibling portal (same email, different row and role) is not the owner.
  const sibling = await signedInVerify(sqlite, db, 'vpro-sibling', googlePurchase({
    purchaseToken: 'vtoken-owner', orderId: 'GPA.v-owner-sib',
    productId: PRO_PRODUCT,
  }))
  assert.equal(sibling.status, 409)

  const restore = await signedInVerify(sqlite, db, 'vrealtor-owner', fresh)
  assert.equal(restore.status, 200, JSON.stringify(restore.json))
  assert.equal(restore.json.duplicate, true)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 1)

  const renewal = await signedInVerify(sqlite, db, 'vrealtor-owner', googlePurchase({
    purchaseToken: 'vtoken-owner', orderId: 'GPA.v-owner-3',
    purchaseTimeMs: now + 364 * DAY, expiryTimeMs: now + 729 * DAY,
  }))
  assert.equal(renewal.status, 200, JSON.stringify(renewal.json))
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 2)
  sqlite.close()
})

test('google-verify: a purchase for the wrong role plan family is refused', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'vpro-1', 'pro', 'vpro@example.com')
  const res = await signedInVerify(sqlite, db, 'vpro-1', googlePurchase({
    purchaseToken: 'vtoken-realtor-plan', orderId: 'GPA.v-wrongrole',
  }))
  assert.equal(res.status, 400)
  assert.match(String(res.json.error), /does not match a Pro plan/)
  assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscriptions'), 0)
  sqlite.close()
})
