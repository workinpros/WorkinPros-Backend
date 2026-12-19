import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { D1Database } from '@cloudflare/workers-types'
import { listRealtorCalendarDeadlines } from './db/queries'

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

test('#188: calendar deadlines come only from active deals', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE transactions (id TEXT PRIMARY KEY, realtor_id TEXT, client_id TEXT, property_address TEXT, status TEXT);
    CREATE TABLE clients (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE deadlines (id TEXT PRIMARY KEY, transaction_id TEXT, kind TEXT, label TEXT, due_at TEXT, is_done INTEGER);
    INSERT INTO clients VALUES ('c1', 'Client One');
    INSERT INTO transactions VALUES
      ('tx-active', 'r1', 'c1', '1 Main St', 'active'),
      ('tx-closed', 'r1', 'c1', '2 Main St', 'closed'),
      ('tx-cancelled', 'r1', 'c1', '3 Main St', 'cancelled'),
      ('tx-other', 'r2', 'c1', '4 Main St', 'active');
    INSERT INTO deadlines VALUES
      ('d-active-past', 'tx-active', 'inspection', 'Inspection', '2020-01-01T00:00:00.000Z', 0),
      ('d-active-done', 'tx-active', 'offer', 'Offer', '2020-01-02T00:00:00.000Z', 1),
      ('d-closed-past', 'tx-closed', 'closing', 'Closing', '2020-01-01T00:00:00.000Z', 0),
      ('d-cancelled-past', 'tx-cancelled', 'closing', 'Closing', '2020-01-01T00:00:00.000Z', 0),
      ('d-other', 'tx-other', 'closing', 'Closing', '2020-01-01T00:00:00.000Z', 0);
  `)
  const rows = await listRealtorCalendarDeadlines(d1(sqlite), 'r1')
  const ids = rows.map((r: any) => r.id).sort()
  assert.deepEqual(ids, ['d-active-done', 'd-active-past'])
})
