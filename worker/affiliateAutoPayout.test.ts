import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { listRepresentativesDueAutoPayout } from './db/queries'
import { AFFILIATE_MIN_WITHDRAW_CENTS } from './services/affiliatePayoutAccount'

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
    CREATE TABLE representatives (
      user_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'active',
      payouts_enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE representative_commissions (
      id TEXT PRIMARY KEY,
      representative_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      available_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `)
  return sqlite
}

function seed(sqlite: DatabaseSync, rep: string, status: string, payouts: number,
  commissions: [number, string][]) {
  sqlite.prepare('INSERT INTO representatives (user_id, status, payouts_enabled) VALUES (?, ?, ?)')
    .run(rep, status, payouts)
  commissions.forEach(([amt, st], i) => {
    sqlite.prepare('INSERT INTO representative_commissions (id, representative_id, amount_cents, status) VALUES (?, ?, ?, ?)')
      .run(`${rep}_c${i}`, rep, amt, st)
  })
}

test('the locked minimum is $15', () => {
  assert.equal(AFFILIATE_MIN_WITHDRAW_CENTS, 1500)
})

test('auto-payout selection: sums AVAILABLE only, respects minimum and account state', async () => {
  const sqlite = openDb()
  seed(sqlite, 'rep_rich', 'active', 1, [[900, 'available'], [900, 'available'], [300, 'pending']])
  seed(sqlite, 'rep_exact', 'active', 1, [[1500, 'available']])
  seed(sqlite, 'rep_poor', 'active', 1, [[1499, 'available']])
  seed(sqlite, 'rep_pending_only', 'active', 1, [[5000, 'pending']])
  seed(sqlite, 'rep_disabled_payouts', 'active', 0, [[5000, 'available']])
  seed(sqlite, 'rep_inactive', 'disabled', 1, [[5000, 'available']])
  const due = await listRepresentativesDueAutoPayout(d1(sqlite), AFFILIATE_MIN_WITHDRAW_CENTS)
  const ids = due.map((r) => r.user_id).sort()
  assert.deepEqual(ids, ['rep_exact', 'rep_rich'])
  const rich = due.find((r) => r.user_id === 'rep_rich')
  assert.equal(Number(rich?.available_cents), 1800)
})
