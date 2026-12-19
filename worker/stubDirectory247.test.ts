// #247: a stub membership (sub_stub_* / sub_demo_*) never counts as
// paying in a live environment — the billing summary's rail rule,
// applied to the directory gates. Complimentary grants stay listed;
// store memberships are judged by their external id, not a leftover
// stub Stripe id.
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { isStubBlockedSubscription, subscriptionRailId } from './services/billingState'
import { isListedDirectoryProRow } from './services/proVisibility'
import { listedRealtorProfile } from './services/listedGates'

test('#247 rail rule matrix', () => {
  const stub = { source: 'stripe', stripe_subscription_id: 'sub_stub_abc', external_id: 'sub_stub_abc' }
  assert.equal(isStubBlockedSubscription(stub, true), true)
  assert.equal(isStubBlockedSubscription(stub, false), false)
  assert.equal(isStubBlockedSubscription({ source: 'stripe', stripe_subscription_id: 'sub_demo_x', external_id: null }, true), true)
  assert.equal(isStubBlockedSubscription({ source: 'stripe', stripe_subscription_id: 'sub_stub_comp_x', external_id: null }, true), false)
  assert.equal(isStubBlockedSubscription({ source: 'stripe', stripe_subscription_id: 'sub_real123', external_id: null }, true), false)
  // Store rows are judged by the external id, never the leftover stub id.
  const apple = { source: 'apple', stripe_subscription_id: 'sub_stub_old', external_id: '1000000123456789' }
  assert.equal(subscriptionRailId(apple), '1000000123456789')
  assert.equal(isStubBlockedSubscription(apple, true), false)
  // A row with no rail id at all is a legacy row, not a stub record.
  assert.equal(isStubBlockedSubscription({ source: 'stripe', stripe_subscription_id: null, external_id: null }, true), false)
  assert.equal(isStubBlockedSubscription(null, true), false)
  assert.equal(isStubBlockedSubscription(undefined, true), false)
})

const listedRow = {
  categories: '["Plumbing"]', business_name: 'Harbor Point Plumbing', full_name: 'Pat Plumber',
  service_area_zip: '02908', sub_status: 'active', bio: 'Full-service plumbing.',
  account_email: 'pat@example.com',
}

test('#247 directory row: stub out, comp in, non-live unchanged', () => {
  const stubRow = { ...listedRow, sub_stripe_id: 'sub_stub_abc', sub_source: 'stripe', sub_external_id: 'sub_stub_abc' }
  assert.equal(isListedDirectoryProRow(stubRow as any, true), false)
  assert.equal(isListedDirectoryProRow(stubRow as any, false), true)
  const compRow = { ...listedRow, sub_stripe_id: 'sub_stub_comp_abc', sub_source: 'stripe', sub_external_id: 'sub_stub_comp_abc' }
  assert.equal(isListedDirectoryProRow(compRow as any, true), true)
  const realRow = { ...listedRow, sub_stripe_id: 'sub_real123', sub_source: 'stripe', sub_external_id: 'sub_real123' }
  assert.equal(isListedDirectoryProRow(realRow as any, true), true)
})

type SQLInputValue = string | number | null
function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async all() { return { results: sqlite.prepare(sql).all(...args) } },
            async first() { return sqlite.prepare(sql).get(...args) ?? null },
            async run() {
              const res = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

test('#247 realtor gate: stub blocked only when live', async () => {
  const s = new DatabaseSync(':memory:')
  s.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, full_name TEXT, email TEXT, deleted_at TEXT, phone TEXT, address TEXT, lat REAL, lng REAL);
    CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, visibility TEXT, brokerage TEXT, areas_served TEXT);
    CREATE TABLE subscriptions (user_id TEXT PRIMARY KEY, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
  `)
  const db = d1(s)
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString()
  s.prepare("INSERT INTO users VALUES ('r1','realtor','active','Rea One','rea@example.com',NULL,'4015550100',NULL,NULL,NULL)").run()
  s.prepare("INSERT INTO realtor_profiles VALUES ('r1','live','Brokerage Inc','[\"Providence, RI\"]')").run()
  s.prepare("INSERT INTO subscriptions VALUES ('r1','active',?,'stripe','sub_stub_abc','sub_stub_abc')").run(future)
  const realtor = { id: 'r1', role: 'realtor', status: 'active' }
  assert.equal(await listedRealtorProfile(db, realtor, true), null)
  assert.ok(await listedRealtorProfile(db, realtor, false))
  assert.ok(await listedRealtorProfile(db, realtor))
  s.prepare("UPDATE subscriptions SET stripe_subscription_id = 'sub_stub_comp_abc', external_id = 'sub_stub_comp_abc' WHERE user_id = 'r1'").run()
  assert.ok(await listedRealtorProfile(db, realtor, true))
})
