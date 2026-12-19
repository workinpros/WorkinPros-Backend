// Google Play Real-time Developer Notifications intake: the Pub/Sub
// push body names a purchase token and an event type; the handler
// re-reads the subscription from the Play Developer API (fetch stubbed
// here with a real subscriptionsv2 answer shape and a real RSA service
// account key, so the OAuth JWT machinery runs for real) and lands
// through the shared subscription doorway. Duplicated notices land one
// paid period; a notice for an unknown account is retryable, never
// acknowledged; a voided purchase tombstones its order id so refunded
// money can never activate later.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { handleGoogleNotification } from './services/googleNotifications'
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
  id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL, full_name TEXT,
  status TEXT NOT NULL DEFAULT 'active', referred_by_representative_id TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE representatives (
  user_id TEXT PRIMARY KEY, referral_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
  updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE representative_commissions (
  id TEXT PRIMARY KEY, stripe_invoice_id TEXT UNIQUE
);
CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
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
CREATE TABLE billing_refund_tombstones (
  source TEXT NOT NULL, external_payment_id TEXT NOT NULL,
  PRIMARY KEY (source, external_payment_id)
);
`

const DAY = 86_400_000
const REALTOR_PRODUCT = 'com.workinpros.app.realtor.annual'

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const SERVICE_ACCOUNT_JSON = JSON.stringify({
  client_email: 'play-test@workinpros.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
})

type Fixture = Record<string, unknown>
const fixtures = new Map<string, Fixture>()

function apiPurchase(over: Fixture = {}): Fixture {
  const now = Date.now()
  return {
    latestOrderId: 'GPA.n-1',
    startTime: new Date(now - DAY).toISOString(),
    subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
    lineItems: [{
      productId: REALTOR_PRODUCT,
      expiryTime: new Date(now + 364 * DAY).toISOString(),
    }],
    ...over,
  }
}

const realFetch = globalThis.fetch
function stubGoogleFetch() {
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'test-token', expires_in: 3600 }), { status: 200 })
    }
    const m = url.match(/subscriptionsv2\/tokens\/(.+)$/)
    if (m) {
      const fx = fixtures.get(decodeURIComponent(m[1]))
      if (!fx) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
      return new Response(JSON.stringify(fx), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 404 })
  }) as typeof fetch
}
function unstubGoogleFetch() {
  globalThis.fetch = realFetch
  fixtures.clear()
}

function envFor(db: unknown, over: Record<string, unknown> = {}) {
  return {
    WORKER_ENV: 'local',
    DB: db,
    GOOGLE_PLAY_PACKAGE_NAME: 'com.workinpros.app',
    GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: SERVICE_ACCOUNT_JSON,
    GOOGLE_PRO_PRODUCT_ID: 'com.workinpros.app.pro.monthly',
    GOOGLE_PRO_ANNUAL_PRODUCT_ID: 'com.workinpros.app.pro.annual',
    GOOGLE_REALTOR_PRODUCT_ID: REALTOR_PRODUCT,
    ...over,
  } as any
}

function pushBody(notice: Record<string, unknown>) {
  return {
    message: {
      data: Buffer.from(JSON.stringify({
        version: '1.0',
        packageName: 'com.workinpros.app',
        eventTimeMillis: String(Date.now()),
        ...notice,
      })).toString('base64'),
      messageId: 'msg-1',
    },
    subscription: 'projects/workinpros/subscriptions/play-rtdn',
  }
}

function subNotice(notificationType: number, purchaseToken: string) {
  return pushBody({
    subscriptionNotification: {
      version: '1.0', notificationType, purchaseToken, subscriptionId: REALTOR_PRODUCT,
    },
  })
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  return { sqlite, db: d1(sqlite) }
}

function count(sqlite: DatabaseSync, sql: string, ...args: SQLInputValue[]): number {
  return (sqlite.prepare(sql).get(...args) as { n: number }).n
}

async function seedGoogleOwner(sqlite: DatabaseSync, db: unknown, env: any) {
  sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)')
    .run('nrealtor', 'realtor', 'nrealtor@example.com', 'Notice Realtor')
  const now = Date.now()
  const res = await applyPaidPeriod(env, {
    userId: 'nrealtor',
    source: 'google',
    externalSubscriptionId: 'ntoken-1',
    externalPaymentId: 'GPA.n-1',
    plan: 'realtor_monthly',
    amountCents: 2499,
    periodStart: new Date(now - DAY).toISOString(),
    periodEnd: new Date(now + 364 * DAY).toISOString(),
    environment: 'Production',
  })
  assert.equal(res.duplicate, false)
}

test('google notifications: not configured acknowledges nothing, test notice is ignored', async () => {
  const { sqlite, db } = openDb()
  const noCfg = await handleGoogleNotification(envFor(db, { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: undefined }), subNotice(4, 'ntoken-1'))
  assert.equal(noCfg.handled, false)
  assert.equal(noCfg.reason, 'not_configured')

  stubGoogleFetch()
  try {
    const res = await handleGoogleNotification(envFor(db), pushBody({ testNotification: { version: '1.0' } }))
    assert.equal(res.handled, true)
    const mismatch = await handleGoogleNotification(envFor(db), {
      message: { data: Buffer.from(JSON.stringify({ packageName: 'com.other.app' })).toString('base64') },
    })
    assert.equal(mismatch.handled, false)
    assert.equal(mismatch.reason, 'package_mismatch')
  } finally { unstubGoogleFetch() }
  sqlite.close()
})

test('google notifications: renewal lands once under duplication; unknown account stays retryable', async () => {
  const { sqlite, db } = openDb()
  const env = envFor(db)
  stubGoogleFetch()
  try {
    // No owner yet: the notice must NOT be acknowledged as handled.
    fixtures.set('ntoken-1', apiPurchase())
    const early = await handleGoogleNotification(env, subNotice(2, 'ntoken-1'))
    assert.equal(early.handled, false)
    assert.equal(early.reason, 'unknown_user')
    assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 0)

    await seedGoogleOwner(sqlite, db, env)
    const now = Date.now()
    fixtures.set('ntoken-1', apiPurchase({
      latestOrderId: 'GPA.n-2',
      startTime: new Date(now + 364 * DAY).toISOString(),
      lineItems: [{ productId: REALTOR_PRODUCT, expiryTime: new Date(now + 729 * DAY).toISOString() }],
    }))
    const renewed = await handleGoogleNotification(env, subNotice(2, 'ntoken-1'))
    assert.equal(renewed.handled, true, JSON.stringify(renewed))
    assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 2)
    // The same notice delivered again lands nothing twice.
    const again = await handleGoogleNotification(env, subNotice(2, 'ntoken-1'))
    assert.equal(again.handled, true)
    assert.ok((again.actions || []).includes('duplicate_payment'))
    assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM subscription_payment_periods'), 2)
    const sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('nrealtor') as any
    assert.equal(sub.status, 'active')
    assert.ok(String(sub.current_period_end) > new Date(now + 700 * DAY).toISOString())
  } finally { unstubGoogleFetch() }
  sqlite.close()
})

test('google notifications: cancel flags the period, hold goes past_due, expiry cancels', async () => {
  const { sqlite, db } = openDb()
  const env = envFor(db)
  await seedGoogleOwner(sqlite, db, env)
  stubGoogleFetch()
  try {
    fixtures.set('ntoken-1', apiPurchase())
    const canceled = await handleGoogleNotification(env, subNotice(3, 'ntoken-1'))
    assert.equal(canceled.handled, true)
    let sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('nrealtor') as any
    assert.equal(sub.cancel_at_period_end, 1)
    assert.equal(sub.status, 'active')

    const hold = await handleGoogleNotification(env, subNotice(5, 'ntoken-1'))
    assert.equal(hold.handled, true)
    sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('nrealtor') as any
    assert.equal(sub.status, 'past_due')

    const expired = await handleGoogleNotification(env, subNotice(13, 'ntoken-1'))
    assert.equal(expired.handled, true)
    sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('nrealtor') as any
    assert.equal(sub.status, 'canceled')
  } finally { unstubGoogleFetch() }
  sqlite.close()
})

test('google notifications: a voided purchase cancels and tombstones the order against late landings', async () => {
  const { sqlite, db } = openDb()
  const env = envFor(db)
  await seedGoogleOwner(sqlite, db, env)
  stubGoogleFetch()
  try {
    const voided = await handleGoogleNotification(env, pushBody({
      voidedPurchaseNotification: {
        purchaseToken: 'ntoken-1', orderId: 'GPA.n-1', productType: 1, refundType: 1,
      },
    }))
    assert.equal(voided.handled, true)
    const sub = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('nrealtor') as any
    assert.equal(sub.status, 'canceled')

    // The refunded period arriving late (out-of-order delivery) can
    // never re-activate: the tombstone stops it in the doorway.
    const late = await applyPaidPeriod(env, {
      userId: 'nrealtor',
      source: 'google',
      externalSubscriptionId: 'ntoken-1',
      externalPaymentId: 'GPA.n-1',
      plan: 'realtor_monthly',
      amountCents: 2499,
      periodStart: new Date(Date.now() - DAY).toISOString(),
      periodEnd: new Date(Date.now() + 364 * DAY).toISOString(),
      environment: 'Production',
    })
    assert.equal(late.duplicate, true)
    assert.equal(late.commission.reason, 'refunded_payment')
    const after = sqlite.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('nrealtor') as any
    assert.equal(after.status, 'canceled')
  } finally { unstubGoogleFetch() }
  sqlite.close()
})

test('google notifications: a license-test renewal earns no commission and no history row', async () => {
  const { sqlite, db } = openDb()
  const env = envFor(db)
  sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)')
    .run('nrep', 'homeowner', 'nrep@example.com', 'Rep')
  sqlite.prepare(
    "INSERT INTO representatives (user_id, referral_code, status) VALUES ('nrep', 'REPNTF01', 'active')",
  ).run()
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, referred_by_representative_id)
     VALUES ('npro', 'pro', 'npro@example.com', 'Test Pro', 'nrep')`,
  ).run()
  const now = Date.now()
  // Seed the owner with the FIRST test purchase (Sandbox environment,
  // like the renewal below): it activates the membership for testing
  // but, by the standing rule, earns nothing and records no history.
  await applyPaidPeriod(env, {
    userId: 'npro', source: 'google',
    externalSubscriptionId: 'ntoken-test', externalPaymentId: 'GPA.t-1',
    plan: 'pro_monthly', amountCents: 999,
    periodStart: new Date(now - DAY).toISOString(),
    periodEnd: new Date(now + 29 * DAY).toISOString(),
    environment: 'Sandbox',
  })

  stubGoogleFetch()
  try {
    fixtures.set('ntoken-test', {
      latestOrderId: 'GPA.t-2',
      startTime: new Date(now + 29 * DAY).toISOString(),
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      testPurchase: {},
      lineItems: [{
        productId: 'com.workinpros.app.pro.monthly',
        expiryTime: new Date(now + 59 * DAY).toISOString(),
      }],
    })
    const res = await handleGoogleNotification(env, pushBody({
      subscriptionNotification: {
        version: '1.0', notificationType: 2, purchaseToken: 'ntoken-test',
        subscriptionId: 'com.workinpros.app.pro.monthly',
      },
    }))
    assert.equal(res.handled, true, JSON.stringify(res))
    assert.ok((res.actions || []).some((a) => a.startsWith('commission_skipped')))
    assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM representative_commissions'), 0)
    assert.equal(count(sqlite, 'SELECT COUNT(*) AS n FROM billing_events'), 0)
  } finally { unstubGoogleFetch() }
  sqlite.close()
})
