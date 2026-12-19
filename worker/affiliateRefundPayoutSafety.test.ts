import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { syncAffiliatePayoutFromTransfer, withdrawAffiliateAvailable } from './services/affiliateWithdraw'
import { reverseCommissionForInvoice } from './services/repCommission'
import { ledgerKeyRefundAfterPayout, ledgerKeyReversed } from './services/affiliateLedger'
import { invoiceIdFromInvoicePayments } from './services/representative'

function d1(sqlite: DatabaseSync, beforeRun?: (sql: string) => Promise<void> | void) {
  let busy = false
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() {
              if (beforeRun && !busy) {
                busy = true
                try { await beforeRun(sql) } finally { busy = false }
              }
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

function seedRep(sqlite: DatabaseSync) {
  sqlite.prepare(
    `INSERT INTO representatives (
       user_id, status, payouts_enabled, stripe_connect_account_id, stripe_connect_onboarded_at
     ) VALUES ('rep_a', 'active', 1, 'acct_mine', '2026-09-01T00:00:00.000Z')`,
  ).run()
}

function seedCommission(
  sqlite: DatabaseSync,
  row: {
    id: string
    invoice: string
    status: string
    amount?: number
    payoutId?: string | null
    paymentIntent?: string | null
  },
) {
  sqlite.prepare(
    `INSERT INTO representative_commissions (
       id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
       amount_cents, platform_amount_cents, status, payout_id, created_at
     ) VALUES (?, 'rep_a', 'pro_1', ?, ?, ?, 0, ?, ?, '2026-09-01T00:00:00.000Z')`,
  ).run(row.id, row.invoice, row.paymentIntent ?? null, row.amount ?? 1500, row.status, row.payoutId ?? null)
}

function seedPayout(
  sqlite: DatabaseSync,
  row: { id: string; amount: number; status?: string; submittedAt?: string | null; transferId?: string | null },
) {
  sqlite.prepare(
    `INSERT INTO representative_payouts (
       id, representative_id, amount_cents, commission_count, status, period_key,
       stripe_transfer_id, submitted_at, created_at
     ) VALUES (?, 'rep_a', ?, 1, ?, ?, ?, ?, '2026-09-01T00:00:00.000Z')`,
  ).run(
    row.id,
    row.amount,
    row.status ?? 'processing',
    `manual:${row.id}`,
    row.transferId ?? null,
    row.submittedAt ?? null,
  )
}

function seedItem(sqlite: DatabaseSync, payoutId: string, commissionId: string, amount = 1500) {
  sqlite.prepare(
    `INSERT INTO representative_payout_items (id, payout_id, commission_id, amount_cents) VALUES (?, ?, ?, ?)`,
  ).run(`item_${payoutId}_${commissionId}`, payoutId, commissionId, amount)
}

function commission(sqlite: DatabaseSync, id: string) {
  return sqlite.prepare(
    'SELECT status, payout_id, failed_reason FROM representative_commissions WHERE id = ?',
  ).get(id) as { status: string; payout_id: string | null; failed_reason: string | null }
}

function payout(sqlite: DatabaseSync, id: string) {
  return sqlite.prepare(
    'SELECT status, stripe_transfer_id, failure_reason, amount_cents FROM representative_payouts WHERE id = ?',
  ).get(id) as { status: string; stripe_transfer_id: string | null; failure_reason: string | null; amount_cents: number }
}

function itemsFor(sqlite: DatabaseSync, payoutId: string) {
  return sqlite.prepare(
    'SELECT commission_id, payout_id FROM representative_payout_items WHERE payout_id = ?',
  ).all(payoutId) as Array<{ commission_id: string; payout_id: string }>
}

function ledger(sqlite: DatabaseSync, commissionId?: string) {
  const sql = commissionId
    ? 'SELECT action, idempotency_key FROM representative_ledger_events WHERE commission_id = ? ORDER BY action'
    : 'SELECT action, idempotency_key FROM representative_ledger_events ORDER BY action'
  return (commissionId ? sqlite.prepare(sql).all(commissionId) : sqlite.prepare(sql).all()) as Array<{
    action: string
    idempotency_key: string
  }>
}

function onboardedAccount() {
  return {
    configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } } } },
    payouts_enabled: true,
    charges_enabled: false,
    details_submitted: true,
  }
}

test('refund before a Transfer reverses the commission and fails the unattempted payout', async () => {
  const sqlite = openDb()
  seedRep(sqlite)
  seedPayout(sqlite, { id: 'po_open', amount: 600 })
  seedCommission(sqlite, { id: 'c_refund', invoice: 'in_refund', status: 'processing', payoutId: 'po_open' })
  seedCommission(sqlite, { id: 'c_other', invoice: 'in_other', status: 'processing', amount: 1500, payoutId: 'po_open' })
  seedItem(sqlite, 'po_open', 'c_refund')
  seedItem(sqlite, 'po_open', 'c_other')
  seedPayout(sqlite, { id: 'po_keep', amount: 1500, status: 'paid', transferId: 'tr_keep' })
  seedCommission(sqlite, { id: 'c_keep', invoice: 'in_keep', status: 'paid', payoutId: 'po_keep' })
  seedItem(sqlite, 'po_keep', 'c_keep')

  const env = envFor(sqlite)
  const posts: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const method = String(init?.method || 'GET').toUpperCase()
    const url = String(input)
    posts.push(`${method} ${url}`)
    if (method === 'POST' && url.includes('/v1/transfers')) {
      return new Response(JSON.stringify({ id: 'tr_should_not' }), { status: 200 })
    }
    return new Response(JSON.stringify(onboardedAccount()), { status: 200 })
  }
  try {
    assert.equal(await reverseCommissionForInvoice(env, 'in_refund', null), true)
    assert.equal(await reverseCommissionForInvoice(env, 'in_refund', null), false)
    assert.equal(commission(sqlite, 'c_refund').status, 'reversed')
    assert.equal(commission(sqlite, 'c_refund').payout_id, null)
    assert.notEqual(commission(sqlite, 'c_refund').status, 'available')
    assert.equal(commission(sqlite, 'c_other').status, 'available')
    assert.equal(commission(sqlite, 'c_other').payout_id, null)
    assert.equal(payout(sqlite, 'po_open').status, 'failed')
    assert.equal(payout(sqlite, 'po_open').stripe_transfer_id, null)
    assert.equal(itemsFor(sqlite, 'po_open').length, 0)
    assert.equal(itemsFor(sqlite, 'po_keep').length, 1)
    assert.deepEqual(
      ledger(sqlite, 'c_refund').map((row) => row.idempotency_key),
      [ledgerKeyReversed('c_refund')],
    )
    const processing = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM representative_payouts WHERE status = 'processing'",
    ).get() as { n: number }
    assert.equal(processing.n, 0)

    const again = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(again.ok, true)
    if (again.ok) {
      assert.equal(again.amount_cents, 1500)
      assert.equal(again.payout_status, 'paid')
    }
    assert.equal(commission(sqlite, 'c_other').status, 'paid')
    assert.equal(commission(sqlite, 'c_refund').status, 'reversed')
    assert.equal(payout(sqlite, 'po_open').status, 'failed')
    const paidPayouts = sqlite.prepare(
      "SELECT id FROM representative_payouts WHERE status = 'paid' AND id != 'po_keep'",
    ).all() as Array<{ id: string }>
    assert.equal(paidPayouts.length, 1)
    const paidItems = itemsFor(sqlite, paidPayouts[0].id)
    assert.equal(paidItems.length, 1)
    assert.equal(paidItems[0].commission_id, 'c_other')
    assert.equal(paidItems[0].payout_id, paidPayouts[0].id)
    assert.equal(posts.filter((line) => line.includes('/v1/transfers')).length, 1)
    assert.equal(ledger(sqlite, 'c_refund').length, 1)
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('refund during an in-flight Transfer stays paid with one refund_after_payout', async () => {
  const sqlite = openDb()
  seedRep(sqlite)
  seedCommission(sqlite, { id: 'c_race', invoice: 'in_race', status: 'available' })
  const env = envFor(sqlite)
  const transfers: Array<{ key: string; amount: string }> = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const method = String(init?.method || 'GET').toUpperCase()
    const url = String(input)
    if (method === 'POST' && url.includes('/v1/transfers')) {
      const body = String(init?.body || '')
      transfers.push({
        key: String((init?.headers as Record<string, string> | undefined)?.['Idempotency-Key'] || ''),
        amount: decodeURIComponent((body.match(/(?:^|&)amount=([^&]+)/) || [])[1] || ''),
      })
      assert.equal(await reverseCommissionForInvoice(env, 'in_race', null), true)
      assert.equal(await reverseCommissionForInvoice(env, 'in_race', null), false)
      const mid = commission(sqlite, 'c_race')
      assert.equal(mid.status, 'processing')
      assert.equal(mid.failed_reason, 'refund_during_transfer')
      assert.equal(ledger(sqlite, 'c_race').length, 0)
      return new Response(JSON.stringify({ id: 'tr_after_refund' }), { status: 200 })
    }
    return new Response(JSON.stringify(onboardedAccount()), { status: 200 })
  }
  try {
    const result = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.payout_status, 'paid')
    const row = commission(sqlite, 'c_race')
    assert.equal(row.status, 'paid')
    assert.equal(row.failed_reason, null)
    assert.notEqual(row.status, 'available')
    const payouts = sqlite.prepare(
      'SELECT id, status, stripe_transfer_id FROM representative_payouts',
    ).all() as Array<{ id: string; status: string; stripe_transfer_id: string }>
    assert.equal(payouts.length, 1)
    assert.equal(payouts[0].status, 'paid')
    assert.equal(payouts[0].stripe_transfer_id, 'tr_after_refund')
    assert.deepEqual(itemsFor(sqlite, payouts[0].id).map((item) => item.commission_id), ['c_race'])
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].amount, '1500')
    assert.equal(transfers[0].key, `aff-withdraw-${payouts[0].id}`)
    const events = ledger(sqlite, 'c_race')
    assert.equal(events.filter((event) => event.action === 'refund_after_payout').length, 1)
    assert.equal(events.find((event) => event.action === 'refund_after_payout')?.idempotency_key, ledgerKeyRefundAfterPayout('c_race'))
    assert.equal(events.some((event) => event.action === 'commission_reversed'), false)

    assert.equal(await reverseCommissionForInvoice(env, 'in_race', null), false)
    assert.equal(ledger(sqlite, 'c_race').filter((event) => event.action === 'refund_after_payout').length, 1)
    assert.equal(commission(sqlite, 'c_race').status, 'paid')
    const second = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(second.ok, false)
    assert.equal(transfers.length, 1)
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_payouts').get() as { n: number }).n, 1)
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('a Transfer that fails after the refund reverses the commission and does not leave it processing', async () => {
  const sqlite = openDb()
  seedRep(sqlite)
  seedCommission(sqlite, { id: 'c_fail', invoice: 'in_fail', status: 'available' })
  seedCommission(sqlite, { id: 'c_later', invoice: 'in_later', status: 'pending', amount: 1500 })
  sqlite.prepare(
    "UPDATE representative_commissions SET release_at = '2099-01-01T00:00:00.000Z' WHERE id = 'c_later'",
  ).run()
  const env = envFor(sqlite)
  let transferCalls = 0
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const method = String(init?.method || 'GET').toUpperCase()
    const url = String(input)
    if (method === 'POST' && url.includes('/v1/transfers')) {
      transferCalls += 1
      await reverseCommissionForInvoice(env, 'in_fail', null)
      return new Response(JSON.stringify({ error: { message: 'Account cannot receive transfers' } }), { status: 400 })
    }
    return new Response(JSON.stringify(onboardedAccount()), { status: 200 })
  }
  try {
    const result = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(result.ok, false)
    assert.equal(transferCalls, 1)
    assert.equal(commission(sqlite, 'c_fail').status, 'reversed')
    assert.equal(commission(sqlite, 'c_fail').payout_id, null)
    assert.notEqual(commission(sqlite, 'c_fail').status, 'available')
    assert.notEqual(commission(sqlite, 'c_fail').status, 'processing')
    const failed = sqlite.prepare(
      "SELECT id, status, stripe_transfer_id FROM representative_payouts",
    ).all() as Array<{ id: string; status: string; stripe_transfer_id: string | null }>
    assert.equal(failed.length, 1)
    assert.equal(failed[0].status, 'failed')
    assert.equal(failed[0].stripe_transfer_id, null)
    assert.equal(itemsFor(sqlite, failed[0].id).length, 0)
    assert.deepEqual(
      ledger(sqlite, 'c_fail').map((row) => row.idempotency_key),
      [ledgerKeyReversed('c_fail')],
    )
    assert.equal(await reverseCommissionForInvoice(env, 'in_fail', null), false)
    assert.equal(ledger(sqlite, 'c_fail').length, 1)
    assert.equal((sqlite.prepare(
      "SELECT COUNT(*) AS n FROM representative_payouts WHERE status = 'processing'",
    ).get() as { n: number }).n, 0)

    sqlite.prepare(
      "UPDATE representative_commissions SET status = 'available', release_at = NULL WHERE id = 'c_later'",
    ).run()
    globalThis.fetch = async (input, init) => {
      const method = String(init?.method || 'GET').toUpperCase()
      const url = String(input)
      if (method === 'POST' && url.includes('/v1/transfers')) {
        transferCalls += 1
        return new Response(JSON.stringify({ id: 'tr_later' }), { status: 200 })
      }
      return new Response(JSON.stringify(onboardedAccount()), { status: 200 })
    }
    const later = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(later.ok, true)
    if (later.ok) assert.equal(later.amount_cents, 1500)
    assert.equal(commission(sqlite, 'c_later').status, 'paid')
    assert.equal(commission(sqlite, 'c_fail').status, 'reversed')
    assert.equal(transferCalls, 2)
    const paid = sqlite.prepare(
      "SELECT id, stripe_transfer_id FROM representative_payouts WHERE status = 'paid'",
    ).all() as Array<{ id: string; stripe_transfer_id: string }>
    assert.equal(paid.length, 1)
    assert.equal(paid[0].stripe_transfer_id, 'tr_later')
    assert.deepEqual(itemsFor(sqlite, paid[0].id).map((item) => item.commission_id), ['c_later'])
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('webhook confirmation after an in-flight refund pays once and does not call Stripe again', async () => {
  const sqlite = openDb()
  seedPayout(sqlite, { id: 'po_fly', amount: 1500, submittedAt: '2026-09-02T00:00:00.000Z', transferId: 'tr_fly' })
  seedCommission(sqlite, { id: 'c_fly', invoice: 'in_fly', status: 'processing', payoutId: 'po_fly' })
  seedItem(sqlite, 'po_fly', 'c_fly')
  const env = envFor(sqlite)
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    throw new Error('no stripe call')
  }
  try {
    assert.equal(await reverseCommissionForInvoice(env, 'in_fly', null), true)
    assert.equal(commission(sqlite, 'c_fly').status, 'processing')
    assert.equal(payout(sqlite, 'po_fly').status, 'processing')
    const handled = await syncAffiliatePayoutFromTransfer(env, {
      id: 'tr_fly',
      status: 'paid',
      metadata: {
        kind: 'affiliate_available_withdrawal',
        payout_id: 'po_fly',
        representative_id: 'rep_a',
      },
    })
    assert.equal(handled.handled, true)
    assert.equal(commission(sqlite, 'c_fly').status, 'paid')
    assert.equal(payout(sqlite, 'po_fly').status, 'paid')
    assert.equal(payout(sqlite, 'po_fly').stripe_transfer_id, 'tr_fly')
    assert.equal(ledger(sqlite, 'c_fly').filter((row) => row.action === 'refund_after_payout').length, 1)
    assert.equal(ledger(sqlite, 'c_fly').some((row) => row.action === 'commission_reversed'), false)
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_payouts').get() as { n: number }).n, 1)
    assert.equal(calls, 0)
    assert.equal((await syncAffiliatePayoutFromTransfer(env, {
      id: 'tr_fly',
      status: 'paid',
      metadata: {
        kind: 'affiliate_available_withdrawal',
        payout_id: 'po_fly',
        representative_id: 'rep_a',
      },
    })).handled, true)
    assert.equal(ledger(sqlite, 'c_fly').filter((row) => row.action === 'refund_after_payout').length, 1)
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('a declined withdrawal deletes only that payout item so the commission can be paid once', async () => {
  const sqlite = openDb()
  seedRep(sqlite)
  seedCommission(sqlite, { id: 'c_retry', invoice: 'in_retry', status: 'available' })
  seedPayout(sqlite, { id: 'po_other', amount: 100, status: 'paid', transferId: 'tr_other' })
  seedCommission(sqlite, { id: 'c_other_paid', invoice: 'in_other_paid', status: 'paid', payoutId: 'po_other' })
  seedItem(sqlite, 'po_other', 'c_other_paid', 100)
  const env = envFor(sqlite)
  const transfers: Array<{ ok: boolean; key: string }> = []
  const original = globalThis.fetch
  let decline = true
  globalThis.fetch = async (input, init) => {
    const method = String(init?.method || 'GET').toUpperCase()
    const url = String(input)
    if (method === 'POST' && url.includes('/v1/transfers')) {
      const key = String((init?.headers as Record<string, string> | undefined)?.['Idempotency-Key'] || '')
      if (decline) {
        transfers.push({ ok: false, key })
        return new Response(JSON.stringify({ error: { message: 'Account cannot receive transfers' } }), { status: 400 })
      }
      transfers.push({ ok: true, key })
      return new Response(JSON.stringify({ id: 'tr_retry_ok' }), { status: 200 })
    }
    return new Response(JSON.stringify(onboardedAccount()), { status: 200 })
  }
  try {
    const declined = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(declined.ok, false)
    assert.equal(commission(sqlite, 'c_retry').status, 'available')
    assert.equal(commission(sqlite, 'c_retry').payout_id, null)
    const failed = sqlite.prepare(
      "SELECT id FROM representative_payouts WHERE status = 'failed'",
    ).all() as Array<{ id: string }>
    assert.equal(failed.length, 1)
    assert.equal(itemsFor(sqlite, failed[0].id).length, 0)
    assert.equal(itemsFor(sqlite, 'po_other').length, 1)
    assert.equal(ledger(sqlite).some((row) => row.action === 'payout_paid'), false)

    decline = false
    const paid = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(paid.ok, true)
    if (paid.ok) {
      assert.equal(paid.amount_cents, 1500)
      assert.equal(paid.payout_status, 'paid')
    }
    assert.equal(commission(sqlite, 'c_retry').status, 'paid')
    const success = sqlite.prepare(
      "SELECT id, stripe_transfer_id FROM representative_payouts WHERE status = 'paid' AND id != 'po_other'",
    ).all() as Array<{ id: string; stripe_transfer_id: string }>
    assert.equal(success.length, 1)
    assert.equal(success[0].stripe_transfer_id, 'tr_retry_ok')
    const retryItems = itemsFor(sqlite, success[0].id)
    assert.equal(retryItems.length, 1)
    assert.equal(retryItems[0].commission_id, 'c_retry')
    assert.equal(retryItems[0].payout_id, success[0].id)
    assert.equal(itemsFor(sqlite, failed[0].id).length, 0)
    assert.equal(itemsFor(sqlite, 'po_other').length, 1)
    assert.equal(transfers.filter((row) => row.ok).length, 1)
    assert.equal(transfers.filter((row) => !row.ok).length, 1)
    assert.notEqual(transfers[0].key, transfers[1].key)
    assert.equal(ledger(sqlite).filter((row) => row.action === 'payout_paid').length, 1)
    assert.equal(ledger(sqlite, 'c_retry').filter((row) => row.action === 'commission_paid').length, 1)
    assert.equal((sqlite.prepare(
      'SELECT COUNT(*) AS n FROM representative_payout_items WHERE commission_id = ?',
    ).get('c_retry') as { n: number }).n, 1)
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('PaymentIntent fallback matches one row and refuses an ambiguous pair', async () => {
  const sqlite = openDb()
  seedCommission(sqlite, { id: 'c_only', invoice: 'in_only', status: 'available', paymentIntent: 'pi_only' })
  const env = envFor(sqlite)
  assert.equal(await reverseCommissionForInvoice(env, '', 'pi_missing'), false)
  assert.equal(commission(sqlite, 'c_only').status, 'available')
  assert.equal(await reverseCommissionForInvoice(env, '', 'pi_only'), true)
  assert.equal(commission(sqlite, 'c_only').status, 'reversed')
  assert.deepEqual(ledger(sqlite, 'c_only').map((row) => row.idempotency_key), [ledgerKeyReversed('c_only')])

  seedCommission(sqlite, { id: 'c_a', invoice: 'in_a', status: 'available', paymentIntent: 'pi_same' })
  seedCommission(sqlite, { id: 'c_b', invoice: 'in_b', status: 'pending', paymentIntent: 'pi_same' })
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    assert.equal(await reverseCommissionForInvoice(env, '', 'pi_same'), false)
  } finally {
    console.warn = originalWarn
  }
  assert.equal(commission(sqlite, 'c_a').status, 'available')
  assert.equal(commission(sqlite, 'c_b').status, 'pending')
  assert.equal(ledger(sqlite, 'c_a').length, 0)
  assert.equal(ledger(sqlite, 'c_b').length, 0)
  assert.equal(warnings.length, 1)
  assert.equal(JSON.stringify(warnings).includes('pi_same'), false)

  assert.equal(invoiceIdFromInvoicePayments({
    has_more: false,
    data: [
      { invoice: 'in_a', payment: { type: 'payment_intent', payment_intent: 'pi_a' } },
      { invoice: 'in_b', payment: { type: 'payment_intent', payment_intent: 'pi_a' } },
    ],
  }, 'pi_a'), null)
  assert.equal(invoiceIdFromInvoicePayments({ has_more: true, data: [] }, 'pi_a'), null)
  assert.equal(invoiceIdFromInvoicePayments({
    has_more: false,
    data: [{ invoice: 'in_one', payment: { type: 'payment_intent', payment_intent: 'pi_one' } }],
  }, 'pi_one'), 'in_one')
  sqlite.close()
})

test('refund write wins before Transfer start, so the withdrawal sends no Transfer', async () => {
  const sqlite = openDb()
  seedRep(sqlite)
  seedCommission(sqlite, { id: 'c_win', invoice: 'in_win', status: 'available' })
  const posts: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const method = String(init?.method || 'GET').toUpperCase()
    const url = String(input)
    posts.push(`${method} ${url}`)
    if (method === 'POST' && url.includes('/v1/transfers')) {
      return new Response(JSON.stringify({ id: 'tr_should_not_send' }), { status: 200 })
    }
    return new Response(JSON.stringify(onboardedAccount()), { status: 200 })
  }
  const env = envFor(sqlite)
  env.DB = d1(sqlite, async (sql) => {
    if (sql.includes('submitted_at = ?') && sql.includes("status = 'reversed'")) {
      await reverseCommissionForInvoice(env, 'in_win', null)
    }
  })
  try {
    const result = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(result.ok, false)
    assert.equal(posts.filter((line) => line.includes('/v1/transfers')).length, 0)
    assert.equal(commission(sqlite, 'c_win').status, 'reversed')
    assert.equal(commission(sqlite, 'c_win').payout_id, null)
    const payouts = sqlite.prepare(
      'SELECT status, stripe_transfer_id FROM representative_payouts',
    ).all() as Array<{ status: string; stripe_transfer_id: string | null }>
    assert.equal(payouts.length, 1)
    assert.equal(payouts[0].status, 'failed')
    assert.equal(payouts[0].stripe_transfer_id, null)
    assert.deepEqual(
      ledger(sqlite, 'c_win').map((row) => row.idempotency_key),
      [ledgerKeyReversed('c_win')],
    )
    assert.equal((sqlite.prepare(
      "SELECT COUNT(*) AS n FROM representative_payouts WHERE status = 'processing'",
    ).get() as { n: number }).n, 0)
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})

test('Transfer-start write wins before the refund claim, so the commission is not reversed', async () => {
  const sqlite = openDb()
  seedPayout(sqlite, { id: 'po_b', amount: 1500 })
  seedCommission(sqlite, { id: 'c_b', invoice: 'in_b', status: 'processing', payoutId: 'po_b' })
  seedItem(sqlite, 'po_b', 'c_b')
  const env = envFor(sqlite)
  env.DB = d1(sqlite, async (sql) => {
    if (sql.includes("status NOT IN ('reversed', 'canceled', 'paid')") && sql.includes('submitted_at IS NOT NULL')) {
      sqlite.prepare(
        `UPDATE representative_payouts SET submitted_at = ? WHERE id = ? AND (submitted_at IS NULL OR submitted_at = '')`,
      ).run('2026-09-02T00:00:00.000Z', 'po_b')
    }
  })
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    throw new Error('no stripe call')
  }
  try {
    assert.equal(await reverseCommissionForInvoice(env, 'in_b', null), true)
    assert.equal(await reverseCommissionForInvoice(env, 'in_b', null), false)
    const mid = commission(sqlite, 'c_b')
    assert.equal(mid.status, 'processing')
    assert.equal(mid.failed_reason, 'refund_during_transfer')
    assert.equal(mid.payout_id, 'po_b')
    assert.equal(ledger(sqlite, 'c_b').some((row) => row.action === 'commission_reversed'), false)
    assert.equal(payout(sqlite, 'po_b').status, 'processing')

    const handled = await syncAffiliatePayoutFromTransfer(env, {
      id: 'tr_b',
      status: 'paid',
      metadata: {
        kind: 'affiliate_available_withdrawal',
        payout_id: 'po_b',
        representative_id: 'rep_a',
      },
    })
    assert.equal(handled.handled, true)
    assert.equal(commission(sqlite, 'c_b').status, 'paid')
    assert.equal(commission(sqlite, 'c_b').failed_reason, null)
    assert.equal(payout(sqlite, 'po_b').status, 'paid')
    assert.equal(payout(sqlite, 'po_b').stripe_transfer_id, 'tr_b')
    const events = ledger(sqlite, 'c_b')
    assert.equal(events.filter((row) => row.action === 'refund_after_payout').length, 1)
    assert.equal(events.find((row) => row.action === 'refund_after_payout')?.idempotency_key, ledgerKeyRefundAfterPayout('c_b'))
    assert.equal(events.some((row) => row.action === 'commission_reversed'), false)
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_payouts').get() as { n: number }).n, 1)
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = original
    sqlite.close()
  }
})
