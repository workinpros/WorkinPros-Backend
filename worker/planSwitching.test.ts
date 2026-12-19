import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  applyPendingPlanIfDue,
  clearPendingPlanChange,
  getSubscription,
  setPendingPlanChange,
  upsertSubscription,
} from './db/queries'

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
  } as any
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      plan TEXT NOT NULL,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      status TEXT NOT NULL DEFAULT 'incomplete',
      current_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00Z',
      source TEXT NOT NULL DEFAULT 'stripe',
      external_id TEXT,
      card_fingerprint TEXT,
      pending_plan TEXT,
      pending_plan_effective_at TEXT
    );
  `)
  return d1(sqlite)
}

const RENEWAL = '2026-12-18T00:00:00.000Z'

async function seedMonthly(db: any) {
  await upsertSubscription(db, {
    user_id: 'user_1', plan: 'pro_monthly', status: 'active',
    stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1',
    current_period_end: RENEWAL,
  })
}

test('schedule + read back a pending plan change', async () => {
  const db = openDb()
  await seedMonthly(db)
  await setPendingPlanChange(db, 'user_1', 'pro_annual', RENEWAL)
  const sub = await getSubscription(db, 'user_1')
  assert.equal(sub.plan, 'pro_monthly')
  assert.equal(sub.pending_plan, 'pro_annual')
  assert.equal(sub.pending_plan_effective_at, RENEWAL)
})

test('no flip when the paid period starts before the renewal', async () => {
  const db = openDb()
  await seedMonthly(db)
  await setPendingPlanChange(db, 'user_1', 'pro_annual', RENEWAL)
  const flipped = await applyPendingPlanIfDue(db, 'sub_1', '2026-11-18T00:00:00.000Z')
  assert.equal(flipped, null)
  const sub = await getSubscription(db, 'user_1')
  assert.equal(sub.plan, 'pro_monthly')
  assert.equal(sub.pending_plan, 'pro_annual')
})

test('flip lands at the renewal and clears the pending change', async () => {
  const db = openDb()
  await seedMonthly(db)
  await setPendingPlanChange(db, 'user_1', 'pro_annual', RENEWAL)
  const flipped = await applyPendingPlanIfDue(db, 'sub_1', RENEWAL)
  assert.deepEqual(flipped, { user_id: 'user_1', plan: 'pro_annual' })
  const sub = await getSubscription(db, 'user_1')
  assert.equal(sub.plan, 'pro_annual')
  assert.equal(sub.pending_plan, null)
  assert.equal(sub.pending_plan_effective_at, null)
  // A second paid period must not flip again.
  assert.equal(await applyPendingPlanIfDue(db, 'sub_1', '2027-12-18T00:00:00.000Z'), null)
})

test('no pending change -> no flip; unknown subscription -> no flip', async () => {
  const db = openDb()
  await seedMonthly(db)
  assert.equal(await applyPendingPlanIfDue(db, 'sub_1', RENEWAL), null)
  assert.equal(await applyPendingPlanIfDue(db, 'sub_nope', RENEWAL), null)
})

test('cancel clears both pending fields', async () => {
  const db = openDb()
  await seedMonthly(db)
  await setPendingPlanChange(db, 'user_1', 'pro_annual', RENEWAL)
  await clearPendingPlanChange(db, 'user_1')
  const sub = await getSubscription(db, 'user_1')
  assert.equal(sub.pending_plan, null)
  assert.equal(sub.pending_plan_effective_at, null)
  assert.equal(sub.plan, 'pro_monthly')
})

test('subscription upserts (summary/status syncs) never wipe a pending change', async () => {
  const db = openDb()
  await seedMonthly(db)
  await setPendingPlanChange(db, 'user_1', 'pro_annual', RENEWAL)
  await upsertSubscription(db, {
    user_id: 'user_1', plan: 'pro_monthly', status: 'active',
    stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1',
    current_period_end: RENEWAL,
  })
  const sub = await getSubscription(db, 'user_1')
  assert.equal(sub.pending_plan, 'pro_annual')
  assert.equal(sub.pending_plan_effective_at, RENEWAL)
})
