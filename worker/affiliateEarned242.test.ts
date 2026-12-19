import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { walletBalances } from './services/affiliateLedger'
import { representativeCommissionTotals } from './db/queries'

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

const NOW = Date.parse('2026-06-15T00:00:00.000Z')

test('#242: wallet earned counts only slices whose period has begun', () => {
  const rows = [
    { status: 'paid', amount_cents: 300, billing_period_start: '2026-01-01T00:00:00.000Z' },
    { status: 'pending', amount_cents: 300, billing_period_start: '2026-06-01T00:00:00.000Z', release_at: '2027-01-01T00:00:00.000Z' },
    { status: 'pending', amount_cents: 300, billing_period_start: '2026-12-01T00:00:00.000Z', release_at: '2027-06-01T00:00:00.000Z' },
    { status: 'reversed', amount_cents: 300, billing_period_start: '2026-01-01T00:00:00.000Z' },
    { status: 'paid', amount_cents: 300, billing_period_start: null },
  ]
  const w = walletBalances(rows as any, NOW)
  assert.equal(w.earned_cents, 900)
  assert.equal(w.paid_cents, 600)
  assert.equal(w.reversed_cents, 300)
})

test('#242: representative totals apply the same earned rule', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE representative_commissions (
      id TEXT PRIMARY KEY, representative_id TEXT, service_provider_id TEXT,
      amount_cents INTEGER, status TEXT, release_at TEXT, frozen_at TEXT,
      paid_at TEXT, billing_period_start TEXT, billing_period_end TEXT, created_at TEXT);
    INSERT INTO representative_commissions (id, representative_id, amount_cents, status, billing_period_start) VALUES
      ('c1', 'rep-1', 300, 'paid', '2026-01-01T00:00:00.000Z'),
      ('c2', 'rep-1', 300, 'pending', '2026-12-01T00:00:00.000Z'),
      ('c3', 'rep-1', 300, 'pending', '2026-06-01T00:00:00.000Z'),
      ('c4', 'rep-1', 300, 'reversed', '2026-01-01T00:00:00.000Z'),
      ('c5', 'rep-2', 900, 'paid', '2026-01-01T00:00:00.000Z');
  `)
  const totals = await representativeCommissionTotals(d1(sqlite), 'rep-1', '2026-06-15T00:00:00.000Z')
  assert.equal(totals.earned_cents, 600)
  assert.equal(totals.paid_cents, 300)
  assert.equal(totals.reversed_cents, 300)
})
