import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { attachStripeSubscriptionByCustomer, upsertSubscription } from './db/queries'
import { claimBillingOperation, effectiveSubscriptionStatus, storeManagedSubscription, subscriptionEntitled } from './services/billingState'
import { isProDirectoryListed } from './services/proVisibility'
import { applyPaidPeriod, applyRailRefund } from './services/subscriptionEvents'

function dbOf(sqlite: DatabaseSync) {
  return { prepare(sql: string) { const st = sqlite.prepare(sql); return { bind(...a: SQLInputValue[]) { return {
    async run() { const r = st.run(...a); return { meta: { changes: Number(r.changes ?? 0) } } },
    async first<T>() { return (st.get(...a) as T | undefined) ?? null },
    async all<T>() { return { results: st.all(...a) as T[] } },
  } } } } } as unknown as D1Database
}
function fresh() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
  CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, full_name TEXT, status TEXT DEFAULT 'active', referred_by_representative_id TEXT, deleted_at TEXT);
  CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT UNIQUE, plan TEXT, stripe_customer_id TEXT, stripe_subscription_id TEXT, status TEXT, current_period_end TEXT, cancel_at_period_end INTEGER DEFAULT 0, source TEXT DEFAULT 'stripe', external_id TEXT, card_fingerprint TEXT, pending_plan TEXT, pending_plan_effective_at TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE subscription_payment_periods (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, external_subscription_id TEXT, external_payment_id TEXT UNIQUE, plan TEXT, amount_cents INTEGER, period_start TEXT, period_end TEXT, card_fingerprint TEXT, created_at TEXT);
  CREATE TABLE billing_events (id TEXT PRIMARY KEY, user_id TEXT, stripe_event_id TEXT UNIQUE, type TEXT, amount_cents INTEGER, payload TEXT, created_at TEXT DEFAULT '2026-01-01');
  CREATE TABLE billing_refund_tombstones (source TEXT, external_payment_id TEXT, created_at TEXT, PRIMARY KEY(source, external_payment_id));
  CREATE TABLE billing_operation_claims (user_id TEXT PRIMARY KEY, claim TEXT, kind TEXT, expires_at TEXT);
  CREATE TABLE representative_commissions (id TEXT PRIMARY KEY, representative_id TEXT, service_provider_id TEXT, stripe_invoice_id TEXT UNIQUE, stripe_payment_intent_id TEXT, amount_cents INTEGER, platform_amount_cents INTEGER, status TEXT, billing_period_start TEXT, billing_period_end TEXT, payment_period_id TEXT, payout_id TEXT, frozen_at TEXT, dispute_id TEXT);
  CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT);
  `)
  return { sqlite, db: dbOf(sqlite) }
}
const future = '2027-06-01T00:00:00.000Z'

test('expired active row is not entitled, store-managed, or listed', () => {
  const sub = { status: 'active', source: 'apple', current_period_end: '2026-01-01T00:00:00.000Z' }
  assert.equal(subscriptionEntitled(sub, '2026-12-16T00:00:00.000Z'), false)
  assert.equal(effectiveSubscriptionStatus(sub, '2026-12-16T00:00:00.000Z'), 'canceled')
  assert.equal(storeManagedSubscription(sub, '2026-12-16T00:00:00.000Z'), false)
  assert.equal(storeManagedSubscription({ ...sub, current_period_end: future }), true)
  assert.equal(isProDirectoryListed({ visibility: 'live', categories: ['Roofing'], businessName: 'A', serviceAreaZip: '02908', stripeLive: true, subscriptionStatus: 'active', subscriptionPeriodEnd: '2026-01-01T00:00:00.000Z' }), false)
})

test('parallel Stripe creation claim has one winner', async () => {
  const { db } = fresh()
  assert.ok(await claimBillingOperation(db, 'u1', 'subscribe'))
  assert.equal(await claimBillingOperation(db, 'u1', 'restart'), null)
})

test('returning Stripe customer: cleared old id lets Checkout attach', async () => {
  const { sqlite, db } = fresh()
  sqlite.prepare("INSERT INTO subscriptions (id,user_id,plan,stripe_customer_id,stripe_subscription_id,status) VALUES ('s','u1','pro_monthly','cus_1','sub_old','canceled')").run()
  await upsertSubscription(db, { user_id: 'u1', plan: 'pro_monthly', status: 'incomplete', stripe_customer_id: 'cus_1', clear_stripe_subscription_id: true, source: 'stripe' })
  await attachStripeSubscriptionByCustomer(db, 'cus_1', 'sub_new')
  assert.equal((sqlite.prepare('SELECT stripe_subscription_id AS id FROM subscriptions').get() as any).id, 'sub_new')
})

test('delayed old Apple period and refund-first never move membership; history keyed once', async () => {
  const { sqlite, db } = fresh()
  const env = { DB: db } as any
  await applyPaidPeriod(env, { userId: 'u1', source: 'apple', externalSubscriptionId: 'orig', externalPaymentId: 'tx-new', plan: 'pro_annual', amountCents: 9999, periodStart: '2027-01-01T00:00:00.000Z', periodEnd: '2028-01-01T00:00:00.000Z', environment: 'Production' })
  await applyPaidPeriod(env, { userId: 'u1', source: 'apple', externalSubscriptionId: 'orig', externalPaymentId: 'tx-new', plan: 'pro_annual', amountCents: 9999, periodStart: '2027-01-01T00:00:00.000Z', periodEnd: '2028-01-01T00:00:00.000Z', environment: 'Production' })
  await applyPaidPeriod(env, { userId: 'u1', source: 'apple', externalSubscriptionId: 'orig', externalPaymentId: 'tx-old', plan: 'pro_monthly', amountCents: 999, periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z', environment: 'Production' })
  let row = sqlite.prepare('SELECT plan,status,current_period_end FROM subscriptions').get() as any
  assert.equal(row.plan, 'pro_annual'); assert.equal(row.current_period_end, '2028-01-01T00:00:00.000Z')
  assert.equal((sqlite.prepare("SELECT COUNT(*) n FROM billing_events WHERE stripe_event_id='history:apple:tx-new'").get() as any).n, 1)
  // Refund of current period ends it; refund-first payment stays dead.
  await applyRailRefund(env, { source: 'apple', externalPaymentId: 'tx-new', externalSubscriptionId: 'orig', periodEnd: '2028-01-01T00:00:00.000Z' })
  row = sqlite.prepare('SELECT status FROM subscriptions').get() as any
  assert.equal(row.status, 'canceled')
  await applyRailRefund(env, { source: 'apple', externalPaymentId: 'tx-late', externalSubscriptionId: 'orig2', periodEnd: '2028-06-01T00:00:00.000Z' })
  const res = await applyPaidPeriod(env, { userId: 'u2', source: 'apple', externalSubscriptionId: 'orig2', externalPaymentId: 'tx-late', plan: 'pro_monthly', amountCents: 999, periodEnd: '2028-06-01T00:00:00.000Z' })
  assert.equal(res.commission.reason, 'refunded_payment')
  assert.equal((sqlite.prepare("SELECT COUNT(*) n FROM subscriptions WHERE user_id='u2'").get() as any).n, 0)
})

test('source guards: sandbox gate, backend pay-at-signup, store doors, grace, webhook history', () => {
  const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url).href), 'utf8')
  const auth = read('./routes/auth.ts'); const billing = read('./routes/billing.ts')
  assert.doesNotMatch(auth, /hold_until_payment === true/)
  assert.match(auth, /origin: 'add-role'/); assert.match(auth, /origin: 'social'/)
  assert.match(auth, /completion_claim = \?/); assert.match(auth, /created_user_id/)
  assert.match(read('./auth/appleAccount.ts'), /type: 'pending'/)
  assert.match(read('./services/appleTransactions.ts'), /APPLE_ALLOW_SANDBOX_IN_PRODUCTION !== 'true'/)
  assert.match(read('./services/appleNotifications.ts'), /gracePeriodExpiresDate/)
  assert.ok((billing.match(/storeRefusal\(c, (sub|existing)\)/g) || []).length >= 8)
  assert.match(billing, /history:stripe:\$\{String\(obj\.id\)\}/)
  assert.match(billing, /claimBillingOperation/)
  assert.doesNotMatch(billing, /type: 'subscription\.active', amount_cents: cents/)
})
