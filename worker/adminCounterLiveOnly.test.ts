import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  adminOverview,
  activeSubscriptionsByPlan,
  countCurrentSubscriptionsForPlan,
} from './db/queries'

// Regression (Dec 22, 2026): the admin Overview paying count, the
// per-plan counts and MRR counted subscription rows whose accounts had
// been retired (tombstoned users keep their subscription rows). After
// the Dec 22 test-account cleanup, production Overview read 8 paying /
// $64.10 while only live accounts held fewer current subs -- the two
// extras were the RP and Demo Realtor demo rows on retired accounts.
// CURRENT_SUB_SQL now requires a LIVE account (deleted_at IS NULL),
// the same rule adminListSubscriptions already applied. These tests run
// the real queries against a real (in-memory) schema.

const migrationsDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'db/migrations')
const FUTURE = '2099-01-01T00:00:00.000Z'

function d1(sqlite: DatabaseSync) {
  const stmt = (sql: string, args: SQLInputValue[]) => ({
    async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
    async all<T>() { return { results: sqlite.prepare(sql).all(...args) as T[] } },
    async run() {
      const info = sqlite.prepare(sql).run(...args)
      return { meta: { changes: Number(info.changes ?? 0) } }
    },
  })
  return {
    prepare(sql: string) {
      return { ...stmt(sql, []), bind: (...args: SQLInputValue[]) => stmt(sql, args) }
    },
    async batch(stmts: Array<{ run: () => Promise<{ meta?: { changes?: number } }> }>) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const out = []
        for (const s of stmts) out.push(await s.run())
        sqlite.exec('COMMIT')
        return out
      } catch (err) {
        try { sqlite.exec('ROLLBACK') } catch { /* already aborted */ }
        throw err
      }
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = OFF')
  for (const file of readdirSync(migrationsDir).filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(migrationsDir, file), 'utf8'))
  }
  sqlite.exec('PRAGMA foreign_keys = ON')
  return { sqlite, db: d1(sqlite) as any }
}

function addUser(sqlite: DatabaseSync, id: string, role: string, email: string, deletedAt: string | null) {
  sqlite.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, auth_provider, deleted_at)
     VALUES (?, ?, ?, 'h', 's', ?, 'active', 'password', ?)`,
  ).run(id, role, email, id, deletedAt)
}

function addSub(sqlite: DatabaseSync, id: string, userId: string, plan: string, status: string, stripeId: string | null, externalId: string | null) {
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end, source, stripe_subscription_id, external_id)
     VALUES (?, ?, ?, ?, ?, 'stripe', ?, ?)`,
  ).run(id, userId, plan, status, FUTURE, stripeId, externalId)
}

function seed(sqlite: DatabaseSync) {
  // Live pro with a current paid sub -- must count.
  addUser(sqlite, 'live-pro', 'pro', 'live-pro@example.com', null)
  addSub(sqlite, 'sub-live-pro', 'live-pro', 'pro_monthly', 'active', 'sub_realLivePro1', 'sub_realLivePro1')
  // Live realtor on a current trial -- must count.
  addUser(sqlite, 'live-realtor', 'realtor', 'live-realtor@example.com', null)
  addSub(sqlite, 'sub-live-realtor', 'live-realtor', 'realtor_monthly', 'trialing', 'sub_realLiveRealtor1', 'sub_realLiveRealtor1')
  // Retired pro whose sub row survived retirement in the RP demo shape
  // (active, in-period, non-stub demo external id) -- must NOT count.
  addUser(sqlite, 'gone-pro', 'pro', 'retired+gone-pro@accounts.invalid', '2026-12-22T00:00:00.000Z')
  addSub(sqlite, 'sub-gone-pro', 'gone-pro', 'pro_monthly', 'active', 'sub_demo_pro', 'sub_demo_pro')
  // Retired realtor with a current-looking real-format sub -- must NOT count.
  addUser(sqlite, 'gone-realtor', 'realtor', 'retired+gone-realtor@accounts.invalid', '2026-12-22T00:00:00.000Z')
  addSub(sqlite, 'sub-gone-realtor', 'gone-realtor', 'realtor_monthly', 'active', 'sub_realGoneRealtor1', 'sub_realGoneRealtor1')
}

test('overview paying count ignores subscription rows on retired accounts', async () => {
  const { sqlite, db } = openDb()
  seed(sqlite)
  const overview: any = await adminOverview(db)
  assert.equal(overview.active_subscriptions, 2)
})

test('per-plan current counts (the MRR source) ignore retired accounts', async () => {
  const { sqlite, db } = openDb()
  seed(sqlite)
  const byPlan = await activeSubscriptionsByPlan(db)
  const map = Object.fromEntries(byPlan.map((r) => [r.plan, r.n]))
  assert.deepEqual(map, { pro_monthly: 1, realtor_monthly: 1 })
  assert.equal(await countCurrentSubscriptionsForPlan(db, 'pro_monthly'), 1)
  assert.equal(await countCurrentSubscriptionsForPlan(db, 'realtor_monthly'), 1)
})

test('counting is display-only: the orphan rows themselves stay in the table', async () => {
  const { sqlite, db } = openDb()
  seed(sqlite)
  await adminOverview(db)
  const row = sqlite.prepare('SELECT COUNT(*) AS n FROM subscriptions').get() as { n: number }
  assert.equal(Number(row.n), 4)
})
