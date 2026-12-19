import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { payoutDestinationFor, withdrawAffiliateAvailable } from './services/affiliateWithdraw'
import { stampPayoutDestinationIfUnset } from './db/queries'

// Real-sqlite harness in the affiliateRefundPayoutSafety.test.ts style,
// with the migration-0116 column present.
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
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE representatives (
      user_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      payouts_enabled INTEGER NOT NULL DEFAULT 1,
      stripe_connect_account_id TEXT,
      stripe_connect_onboarded_at TEXT,
      bank_account_last4 TEXT,
      updated_at TEXT
    );
    CREATE TABLE representative_commissions (
      id TEXT PRIMARY KEY,
      representative_id TEXT NOT NULL,
      service_provider_id TEXT NOT NULL,
      stripe_invoice_id TEXT NOT NULL UNIQUE,
      stripe_payment_intent_id TEXT,
      stripe_transfer_id TEXT,
      amount_cents INTEGER NOT NULL,
      platform_amount_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      payout_id TEXT,
      billing_period_start TEXT,
      billing_period_end TEXT,
      failed_reason TEXT,
      paid_at TEXT,
      reversed_at TEXT,
      release_at TEXT,
      available_at TEXT,
      created_at TEXT,
      hold_days INTEGER,
      payment_at TEXT,
      payment_period_id TEXT,
      dispute_id TEXT,
      frozen_at TEXT
    );
    CREATE TABLE representative_payouts (
      id TEXT PRIMARY KEY,
      representative_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      commission_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      period_key TEXT NOT NULL,
      stripe_transfer_id TEXT,
      destination_account_id TEXT,
      failure_reason TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT,
      submitted_at TEXT,
      paid_at TEXT,
      UNIQUE(representative_id, period_key)
    );
    CREATE TABLE representative_payout_items (
      id TEXT PRIMARY KEY,
      payout_id TEXT NOT NULL,
      commission_id TEXT NOT NULL UNIQUE,
      amount_cents INTEGER NOT NULL
    );
    CREATE TABLE representative_ledger_events (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      representative_id TEXT,
      commission_id TEXT,
      payout_id TEXT,
      actor_id TEXT,
      detail TEXT,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT UNIQUE
    );
  `)
  return sqlite
}

function envFor(sqlite: DatabaseSync) {
  return {
    STRIPE_SECRET_KEY: 'sk_test_fixture',
    WORKER_ENV: 'local',
    DB: d1(sqlite),
  } as any
}

function seedRep(sqlite: DatabaseSync, account: string) {
  sqlite.prepare(
    `INSERT INTO representatives (
       user_id, status, payouts_enabled, stripe_connect_account_id, stripe_connect_onboarded_at
     ) VALUES ('rep_a', 'active', 1, ?, '2026-09-01T00:00:00.000Z')`,
  ).run(account)
}

function seedCommission(
  sqlite: DatabaseSync,
  row: { id: string; invoice: string; status: string; amount?: number; payoutId?: string | null },
) {
  sqlite.prepare(
    `INSERT INTO representative_commissions (
       id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
       amount_cents, platform_amount_cents, status, payout_id, created_at
     ) VALUES (?, 'rep_a', 'pro_1', ?, NULL, ?, 0, ?, ?, '2026-09-01T00:00:00.000Z')`,
  ).run(row.id, row.invoice, row.amount ?? 1500, row.status, row.payoutId ?? null)
}

function seedPayout(
  sqlite: DatabaseSync,
  row: { id: string; amount: number; transferId?: string | null; destination?: string | null },
) {
  sqlite.prepare(
    `INSERT INTO representative_payouts (
       id, representative_id, amount_cents, commission_count, status, period_key,
       stripe_transfer_id, destination_account_id, submitted_at, created_at
     ) VALUES (?, 'rep_a', ?, 1, 'processing', ?, ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`,
  ).run(row.id, row.amount, `manual:${row.id}`, row.transferId ?? null, row.destination ?? null)
}

function seedItem(sqlite: DatabaseSync, payoutId: string, commissionId: string, amount = 1500) {
  sqlite.prepare(
    'INSERT INTO representative_payout_items (id, payout_id, commission_id, amount_cents) VALUES (?, ?, ?, ?)',
  ).run(`item_${payoutId}_${commissionId}`, payoutId, commissionId, amount)
}

function payoutRow(sqlite: DatabaseSync, id: string) {
  return sqlite.prepare(
    'SELECT status, stripe_transfer_id, destination_account_id FROM representative_payouts WHERE id = ?',
  ).get(id) as { status: string; stripe_transfer_id: string | null; destination_account_id: string | null }
}

function onboardedBody() {
  return {
    configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } } } },
    payouts_enabled: true,
    charges_enabled: false,
    details_submitted: true,
  }
}

// Fetch stub: records every transfer destination; transfer payloads are
// served per call from the queue.
function stubStripe(transfers: Array<{ destination: string }>, payloads: any[]) {
  let calls = 0
  return (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    if (method === 'POST' && /\/v1\/transfers/.test(url)) {
      const body = String(init?.body || '')
      const destination = decodeURIComponent((body.match(/(?:^|&)destination=([^&]+)/) || [])[1] || '')
      transfers.push({ destination })
      const payload = payloads[calls] ?? { id: `tr_call_${calls}` }
      calls += 1
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify(onboardedBody()), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as any
}

test('#243: the pure rule — a stamped destination wins, an unstamped one follows the caller', () => {
  assert.equal(payoutDestinationFor({ destination_account_id: 'acct_first' }, 'acct_second'), 'acct_first')
  assert.equal(payoutDestinationFor({ destination_account_id: null }, 'acct_second'), 'acct_second')
  assert.equal(payoutDestinationFor({ destination_account_id: '' }, 'acct_second'), 'acct_second')
  assert.equal(payoutDestinationFor({ destination_account_id: '  ' }, 'acct_second'), 'acct_second')
  assert.equal(payoutDestinationFor({}, 'acct_second'), 'acct_second')
})

test('#243: the stamp lands once and is never overwritten', async () => {
  const sqlite = openDb()
  seedRep(sqlite, 'acct_first')
  seedPayout(sqlite, { id: 'po_stamp', amount: 1500 })
  const db = d1(sqlite) as any
  await stampPayoutDestinationIfUnset(db, 'po_stamp', 'rep_a', 'acct_first')
  assert.equal(payoutRow(sqlite, 'po_stamp').destination_account_id, 'acct_first')
  await stampPayoutDestinationIfUnset(db, 'po_stamp', 'rep_a', 'acct_second')
  assert.equal(payoutRow(sqlite, 'po_stamp').destination_account_id, 'acct_first')
  sqlite.close()
})

test('#243: a resumed payout pays the account it started with, not the current one', async () => {
  const sqlite = openDb()
  seedRep(sqlite, 'acct_first')
  seedCommission(sqlite, { id: 'c_frz', invoice: 'in_frz', status: 'available', amount: 1500 })
  const env = envFor(sqlite)
  const transfers: Array<{ destination: string }> = []
  const original = globalThis.fetch
  globalThis.fetch = stubStripe(transfers, [
    { id: 'tr_p1', status: 'pending' }, // first send: submitted, still processing
    { id: 'tr_p2' },                    // resume: confirmed
  ])
  try {
    const first = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(first.ok, true)
    if (first.ok) assert.equal(first.payout_status, 'processing')
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].destination, 'acct_first')
    const rows = sqlite.prepare(
      "SELECT id FROM representative_payouts WHERE representative_id = 'rep_a'",
    ).all() as Array<{ id: string }>
    assert.equal(rows.length, 1)
    const payoutId = rows[0].id
    assert.equal(payoutRow(sqlite, payoutId).destination_account_id, 'acct_first')
    assert.equal(payoutRow(sqlite, payoutId).status, 'processing')

    // The affiliate swaps their Connect account before the payout lands.
    sqlite.prepare("UPDATE representatives SET stripe_connect_account_id = 'acct_second' WHERE user_id = 'rep_a'").run()

    const resumed = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(resumed.ok, true)
    if (resumed.ok) assert.equal(resumed.payout_status, 'paid')
    assert.equal(transfers.length, 2)
    assert.equal(transfers[1].destination, 'acct_first', 'resume must pay the starting account')
    assert.equal(payoutRow(sqlite, payoutId).destination_account_id, 'acct_first')
    assert.equal(payoutRow(sqlite, payoutId).status, 'paid')
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('#243: a legacy unstamped payout follows the current account once, then is frozen', async () => {
  const sqlite = openDb()
  seedRep(sqlite, 'acct_second')
  seedPayout(sqlite, { id: 'po_legacy', amount: 1500, transferId: 'tr_old', destination: null })
  seedCommission(sqlite, { id: 'c_leg', invoice: 'in_leg', status: 'processing', amount: 1500, payoutId: 'po_legacy' })
  seedItem(sqlite, 'po_legacy', 'c_leg')
  const env = envFor(sqlite)
  const transfers: Array<{ destination: string }> = []
  const original = globalThis.fetch
  globalThis.fetch = stubStripe(transfers, [{ id: 'tr_new' }])
  try {
    const resumed = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(resumed.ok, true)
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].destination, 'acct_second')
    assert.equal(payoutRow(sqlite, 'po_legacy').destination_account_id, 'acct_second')
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('#243: migration 0116 adds the destination column', () => {
  const sql = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'db/migrations/0116_payout_destination.sql'), 'utf8')
  assert.match(sql, /ALTER TABLE representative_payouts ADD COLUMN destination_account_id TEXT/)
})
