// Buy & Sell list extras (p258): checklist counts and the next open
// deadline ride listTransactions itself, so the app stops fetching one
// full workspace per card. Additive only - same rows, same order, same
// owner scope. Real query against a sqlite-backed D1 shim.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { listTransactions } from './db/queries'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const boundStmt = (bound: SQLInputValue[]) => ({
        sql,
        args: bound,
        async run() {
          const res = sqlite.prepare(sql).run(...bound)
          return { meta: { changes: Number(res.changes ?? 0) } }
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...bound) as T | undefined) ?? null
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...bound) }
        },
      })
      return {
        ...boundStmt([]),
        bind(...args: SQLInputValue[]) {
          return boundStmt(args)
        },
      }
    },
  }
}

test('listTransactions carries checklist counts and the next open deadline, owner-scoped', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE clients (id TEXT PRIMARY KEY, realtor_id TEXT, name TEXT);
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, client_id TEXT,
      property_address TEXT, side TEXT, title TEXT, status TEXT,
      created_at TEXT
    );
    CREATE TABLE checklist_items (
      id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, label TEXT,
      is_complete INTEGER NOT NULL DEFAULT 0, sort INTEGER, created_at TEXT
    );
    CREATE TABLE deadlines (
      id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, kind TEXT,
      label TEXT, due_at TEXT, is_done INTEGER
    );
    INSERT INTO clients VALUES ('c1', 'r1', 'Alex Client');
    INSERT INTO transactions VALUES ('t1', 'r1', 'c1', '1 Main St', 'buyer', NULL, 'active', '2026-12-02');
    INSERT INTO transactions VALUES ('t2', 'r1', NULL, '2 Oak St', 'seller', NULL, 'active', '2026-12-01');
    INSERT INTO transactions VALUES ('t3', 'other', NULL, '3 Pine St', 'buyer', NULL, 'active', '2026-12-03');
    INSERT INTO checklist_items (id, transaction_id, label, is_complete) VALUES
      ('i1', 't1', 'Offer', 1), ('i2', 't1', 'Inspection', 1),
      ('i3', 't1', 'Closing', 0), ('i4', 't3', 'Other deal', 1);
    INSERT INTO deadlines VALUES
      ('d1', 't1', 'inspection', NULL, '2026-12-05', 1),
      ('d2', 't1', 'closing', 'Closing day', '2026-12-20', 0),
      ('d3', 't1', 'financing', NULL, '2026-12-10', NULL),
      ('d4', 't3', 'closing', NULL, '2026-12-04', 0);
  `)
  const rows = await listTransactions(d1(sqlite) as never, 'r1')
  assert.deepEqual(rows.map((r: any) => r.id), ['t1', 't2'])
  const [t1, t2] = rows
  assert.equal(t1.client_name, 'Alex Client')
  assert.equal(Number(t1.checklist_done), 2)
  assert.equal(Number(t1.checklist_total), 3)
  // Earliest OPEN deadline wins; a NULL is_done is open, a done one is not.
  assert.equal(t1.next_deadline_kind, 'financing')
  assert.equal(t1.next_deadline_due_at, '2026-12-10')
  assert.equal(Number(t2.checklist_done), 0)
  assert.equal(Number(t2.checklist_total), 0)
  assert.equal(t2.next_deadline_due_at, null)
})
