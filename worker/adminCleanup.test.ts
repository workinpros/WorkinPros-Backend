import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import {
  adminOverview,
  adminOpsSnapshot,
  adminGlobalSearch,
  countCurrentSubscriptionsForPlan,
} from './db/queries'

// Admin-cleanup (Dec 22, 2026): every admin page must count from ONE
// source. Before the fix, production showed Users 219 vs 229, active
// subs 62 vs 61 vs 63, and affiliates 18 vs an empty list. These tests
// pin the unified definitions with a routing fake D1.

const ROLE_COUNTS: Record<string, number> = {
  homeowner: 2, pro: 3, realtor: 4, representative: 5, admin: 1,
}

function fakeDb() {
  const seen: string[] = []
  const db = {
    prepare(sql: string) {
      seen.push(sql)
      const stmt = {
        bind() { return stmt },
        async all() {
          // ops: raw representatives table count (includes deleted-user reps)
          if (sql.includes('FROM representatives GROUP BY status')) {
            return { results: [{ k: 'active', n: 18 }] }
          }
          // ops: live-joined representatives (the list's own source)
          if (sql.includes('representatives r JOIN users')) {
            return { results: [{ k: 'active', n: 17 }] }
          }
          // ops: current subscriptions split by status
          if (sql.includes('FROM subscriptions') && sql.includes('sub_stub')) {
            return { results: [{ k: 'active', n: 7 }, { k: 'trialing', n: 1 }] }
          }
          // ops: raw subscriptions by status (history statuses)
          if (sql.includes('FROM subscriptions GROUP BY status')) {
            return { results: [{ k: 'active', n: 61 }, { k: 'trialing', n: 1 }, { k: 'past_due', n: 1 }, { k: 'canceled', n: 5 }] }
          }
          if (sql.includes('FROM contact_submissions')) {
            return { results: [{ id: 'c1', name: 'Kevin Hernandez', email: 'k@example.com', subject: 'Buying', snippet: 'hi', created_at: '2026-07-03' }] }
          }
          if (sql.includes('FROM messages m')) {
            return { results: [{ id: 'conv1', conversation_id: 'conv1', snippet: 'hello', created_at: '2026-07-03', sender_name: 'Kevin Hernandez', sender_email: 'k@example.com' }] }
          }
          return { results: [] }
        },
        async first() {
          const role = /role='(\w+)'/.exec(sql)?.[1]
          if (role && role in ROLE_COUNTS) return { n: ROLE_COUNTS[role] }
          // overview current-subscription count (CURRENT_SUB_SQL markers)
          if (sql.includes('FROM subscriptions') && sql.includes('sub_stub')) return { n: 8 }
          if (sql.includes('FROM subscriptions')) return { n: 62 }
          return { n: 0 }
        },
      }
      return stmt
    },
  } as unknown as D1Database
  return { db, seen }
}

test('overview user total includes representatives (219 vs 229 fix)', async () => {
  const { db } = fakeDb()
  const overview: any = await adminOverview(db)
  assert.equal(overview.users.representatives, 5)
  assert.equal(overview.users.total, 2 + 3 + 4 + 5 + 1)
})

test('overview active subscriptions use the current (in-period, non-stub) definition', async () => {
  const { db, seen } = fakeDb()
  const overview: any = await adminOverview(db)
  assert.equal(overview.active_subscriptions, 8)
  const subCountSql = seen.find((q) => q.includes('COUNT(*) n FROM subscriptions'))
  assert.ok(subCountSql && subCountSql.includes('sub_stub'), 'active-sub count must exclude stub rows')
  assert.ok(subCountSql && subCountSql.includes('current_period_end'), 'active-sub count must exclude lapsed rows')
})

test('ops affiliates totals come from the live-joined list source (18 vs 17 fix)', async () => {
  const { db } = fakeDb()
  const ops: any = await adminOpsSnapshot(db)
  assert.equal(ops.affiliates.total, 17)
  assert.equal(ops.affiliates.active, 17)
})

test('ops subscription bars: active/trialing are current counts, history stays raw', async () => {
  const { db } = fakeDb()
  const ops: any = await adminOpsSnapshot(db)
  assert.equal(ops.subscriptions.active, 7)
  assert.equal(ops.subscriptions.trialing, 1)
  assert.equal(ops.subscriptions.past_due, 1)
  assert.equal(ops.subscriptions.canceled, 5)
})

test('per-plan current count binds the plan and the shared predicate', async () => {
  const { db, seen } = fakeDb()
  const n = await countCurrentSubscriptionsForPlan(db, 'pro_monthly')
  assert.equal(n, 8) // fake returns 8 for any current-sub count
  const sql = seen.find((q) => q.includes('plan = ?'))
  assert.ok(sql && sql.includes('sub_stub'))
})

test('global search finds contact-form submissions and message threads', async () => {
  const { db } = fakeDb()
  const res: any = await adminGlobalSearch(db, 'Kevin')
  assert.equal(res.contacts.length, 1)
  assert.equal(res.contacts[0].name, 'Kevin Hernandez')
  assert.equal(res.messages.length, 1)
  assert.equal(res.messages[0].conversation_id, 'conv1')
})
