import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { billingEventPlan, customerBillingHistoryPage } from './services/billingHistory'

type SQLInputValue = string | number | null

function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async all() {
              return { results: sqlite.prepare(sql).all(...args) }
            },
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null
            },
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

function seed() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE billing_events (id TEXT PRIMARY KEY, user_id TEXT, stripe_event_id TEXT UNIQUE,
      type TEXT NOT NULL, amount_cents INTEGER, payload TEXT, created_at TEXT NOT NULL);
  `)
  const rows: string[] = []
  for (let i = 0; i < 5; i++) {
    rows.push(`('ev-${i}', 'u1', 'history:stripe:in_${i}', 'invoice.paid', ${1000 + i}, '{"plan":"pro_monthly"}', '2026-01-01T00:00:00.000Z')`)
  }
  rows.push(`('ev-old', 'u1', 'history:apple:tx_1', 'subscription.active', 9999, NULL, '2025-12-01T00:00:00.000Z')`)
  rows.push(`('ev-bad', 'u1', 'history:stripe:in_bad', 'invoice.paid', 500, 'not json', '2025-11-01T00:00:00.000Z')`)
  rows.push(`('ev-other', 'u2', 'history:stripe:in_x', 'invoice.paid', 500, '{"plan":"pro_annual"}', '2026-01-01T00:00:00.000Z')`)
  sqlite.exec(`INSERT INTO billing_events VALUES ${rows.join(',')}`)
  return d1(sqlite)
}

test('#235: rows carry the plan from when the money moved', async () => {
  const db = seed()
  const env = { DB: db, WORKER_ENV: 'development', STRIPE_SECRET_KEY: '' } as any
  const page = await customerBillingHistoryPage(env, 'u1', 20, 0)
  const byAmount = new Map(page.history.map((h: any) => [h.amount_cents, h]))
  assert.equal(byAmount.get(1000)?.plan, 'pro_monthly')
  assert.equal(page.history.find((h: any) => h.type === 'subscription.active')?.plan, null)
  assert.equal(page.history.find((h: any) => h.amount_cents === 500)?.plan, null)
  assert.equal(page.total, 7)
})

test('#235: paging over one shared timestamp repeats nothing', async () => {
  const db = seed()
  const env = { DB: db, WORKER_ENV: 'development', STRIPE_SECRET_KEY: '' } as any
  const seen: number[] = []
  let offset = 0
  for (let i = 0; i < 5; i++) {
    const page = await customerBillingHistoryPage(env, 'u1', 2, offset)
    seen.push(...page.history.map((h: any) => h.amount_cents))
    if (page.next_offset == null) break
    offset = page.next_offset
  }
  assert.equal(seen.length, 7)
  assert.equal(new Set(seen).size, 7)
})

test('#235: plan parsing is strict', () => {
  assert.equal(billingEventPlan({ payload: '{"plan":"pro_annual"}' }), 'pro_annual')
  assert.equal(billingEventPlan({ payload: '{"plan":"made_up"}' }), null)
  assert.equal(billingEventPlan({ payload: '{"other":1}' }), null)
  assert.equal(billingEventPlan({ payload: null }), null)
})
