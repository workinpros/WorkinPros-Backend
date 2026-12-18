import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { recordBillingEvent } from './db/queries'
import { ledgerKeyRefundAfterPayout, ledgerKeyReversed } from './services/affiliateLedger'
import { reverseCommissionForInvoice } from './services/repCommission'
import {
  chargeRefundReversesCommission,
  invoiceIdFromInvoicePayments,
  resolveRefundCommissionLink,
  shapeInvoiceForCommission,
} from './services/representative'
import { lookupInvoiceIdForPaymentIntent } from './services/stripe'

type Row = {
  id: string
  status: string
  representative_id: string
  amount_cents: number
  stripe_invoice_id: string
  stripe_payment_intent_id: string | null
  stripe_transfer_id: string | null
  payout_id: string | null
}

function commissionDb(rows: Row[]) {
  const ledger: Array<{ action: string; key: string }> = []
  const keys = new Set<string>()
  let statusWrites = 0
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('stripe_invoice_id = ?')) {
                  return rows.find((row) => row.stripe_invoice_id === args[0]) ?? null
                }
                return null
              },
              async all() {
                if (sql.includes('stripe_payment_intent_id = ?')) {
                  return {
                    results: rows.filter((row) => row.stripe_payment_intent_id && row.stripe_payment_intent_id === args[0]),
                  }
                }
                return { results: [] }
              },
              async run() {
                if (sql.includes("status = 'reversed'") && sql.includes('NOT IN')) {
                  const row = rows.find((item) => item.id === args[1])
                  if (!row || row.status === 'reversed' || row.status === 'canceled') {
                    return { meta: { changes: 0 } }
                  }
                  row.status = 'reversed'
                  statusWrites += 1
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('INSERT INTO representative_ledger_events')) {
                  const key = String(args[args.length - 1] ?? '')
                  if (keys.has(key)) {
                    throw new Error('UNIQUE constraint failed: representative_ledger_events.idempotency_key')
                  }
                  keys.add(key)
                  ledger.push({ action: String(args[1]), key })
                  return { meta: { changes: 1 } }
                }
                throw new Error(`unexpected sql: ${sql}`)
              },
            }
          },
        }
      },
    },
  }
  return {
    env: env as any,
    rows,
    ledger,
    statusWrites: () => statusWrites,
  }
}

function payments(invoiceId: string, paymentIntentId: string) {
  return {
    object: 'list',
    has_more: false,
    data: [{
      id: 'inpay_test',
      invoice: invoiceId,
      payment: { type: 'payment_intent', payment_intent: paymentIntentId },
    }],
  }
}

test('full refund uses Charge.invoice and reverses an unpaid commission', async () => {
  let lookups = 0
  const link = await resolveRefundCommissionLink(
    { invoice: 'in_full', payment_intent: 'pi_full' },
    async () => { lookups += 1; return 'in_wrong' },
  )
  assert.equal(lookups, 0)
  assert.equal(link.invoiceId, 'in_full')
  const db = commissionDb([{
    id: 'c_full', status: 'available', representative_id: 'r1', amount_cents: 300,
    stripe_invoice_id: 'in_full', stripe_payment_intent_id: null, stripe_transfer_id: null, payout_id: null,
  }])
  assert.equal(await reverseCommissionForInvoice(db.env, link.invoiceId, link.paymentIntentId), true)
  assert.equal(db.rows[0].status, 'reversed')
  assert.equal(db.ledger.length, 1)
  assert.equal(db.ledger[0].key, ledgerKeyReversed('c_full'))
  assert.equal(db.statusWrites(), 1)
})

test('full refund with a null Charge.invoice follows the PaymentIntent invoice payment', async () => {
  const payload = {
    has_more: false,
    data: [
      { invoice: 'in_other', payment: { type: 'payment_intent', payment_intent: 'pi_other' } },
      { invoice: 'in_match', payment: { type: 'payment_intent', payment_intent: { id: 'pi_match' } } },
    ],
  }
  assert.equal(invoiceIdFromInvoicePayments(payload, 'pi_match'), 'in_match')
  const link = await resolveRefundCommissionLink(
    { invoice: null, payment_intent: 'pi_match' },
    async (paymentIntentId) => invoiceIdFromInvoicePayments(payload, paymentIntentId),
  )
  const db = commissionDb([
    {
      id: 'c_other', status: 'available', representative_id: 'r1', amount_cents: 300,
      stripe_invoice_id: 'in_other', stripe_payment_intent_id: null, stripe_transfer_id: null, payout_id: null,
    },
    {
      id: 'c_match', status: 'pending', representative_id: 'r1', amount_cents: 300,
      stripe_invoice_id: 'in_match', stripe_payment_intent_id: null, stripe_transfer_id: null, payout_id: null,
    },
  ])
  assert.equal(await reverseCommissionForInvoice(db.env, link.invoiceId, link.paymentIntentId), true)
  assert.equal(db.rows.find((row) => row.id === 'c_match')?.status, 'reversed')
  assert.equal(db.rows.find((row) => row.id === 'c_other')?.status, 'available')
  assert.deepEqual(db.ledger.map((row) => row.key), [ledgerKeyReversed('c_match')])
})

test('full refund after payout with a null Charge.invoice writes one refund_after_payout event', async () => {
  const db = commissionDb([{
    id: 'c_paid', status: 'paid', representative_id: 'r1', amount_cents: 300,
    stripe_invoice_id: 'in_paid', stripe_payment_intent_id: null,
    stripe_transfer_id: 'tr_done', payout_id: 'po_done',
  }])
  const link = await resolveRefundCommissionLink(
    { invoice: null, payment_intent: 'pi_paid' },
    async () => 'in_paid',
  )
  const first = await reverseCommissionForInvoice(db.env, link.invoiceId, link.paymentIntentId)
  const second = await reverseCommissionForInvoice(db.env, link.invoiceId, link.paymentIntentId)
  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal(db.rows[0].status, 'paid')
  assert.equal(db.rows[0].payout_id, 'po_done')
  assert.equal(db.rows[0].stripe_transfer_id, 'tr_done')
  assert.equal(db.statusWrites(), 0)
  assert.equal(db.ledger.length, 1)
  assert.equal(db.ledger[0].action, 'refund_after_payout')
  assert.equal(db.ledger[0].key, ledgerKeyRefundAfterPayout('c_paid'))
})

test('duplicate charge.refunded billing event is not inserted twice', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE billing_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      stripe_event_id TEXT UNIQUE,
      type TEXT NOT NULL,
      amount_cents INTEGER,
      payload TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `)
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async run() {
              sqlite.prepare(sql).run(...args)
              return { meta: { changes: 1 } }
            },
          }
        },
      }
    },
  }
  const event = { stripe_event_id: 'evt_refund_once', type: 'charge.refunded', amount_cents: null, payload: '{}' }
  assert.equal(await recordBillingEvent(db as any, event), true)
  assert.equal(await recordBillingEvent(db as any, event), false)
  const count = sqlite.prepare('SELECT COUNT(*) AS n FROM billing_events WHERE stripe_event_id = ?').get('evt_refund_once') as { n: number }
  assert.equal(count.n, 1)
  sqlite.close()
})

test('a partial refund does not qualify as a full commission reversal', () => {
  assert.equal(chargeRefundReversesCommission({ refunded: false, amount: 999, amount_refunded: 50 }), false)
  assert.equal(chargeRefundReversesCommission({ refunded: true, amount: 999, amount_refunded: 999 }), true)
  const billing = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'routes/billing.ts'), 'utf8')
  assert.match(billing, /charge\.refunded' && chargeRefundReversesCommission\(obj\)/)
  assert.doesNotMatch(billing, /charge\.refunded' && obj\?\.payment_intent/)
})

test('one PaymentIntent commission matches; zero or two do not', async () => {
  const one = commissionDb([{
    id: 'c_one', status: 'available', representative_id: 'r1', amount_cents: 300,
    stripe_invoice_id: 'in_one', stripe_payment_intent_id: 'pi_one', stripe_transfer_id: null, payout_id: null,
  }])
  assert.equal(await reverseCommissionForInvoice(one.env, '', 'pi_one'), true)
  assert.equal(one.rows[0].status, 'reversed')
  assert.deepEqual(one.ledger.map((row) => row.key), [ledgerKeyReversed('c_one')])

  const none = commissionDb([{
    id: 'c_other', status: 'available', representative_id: 'r1', amount_cents: 300,
    stripe_invoice_id: 'in_other', stripe_payment_intent_id: 'pi_other', stripe_transfer_id: null, payout_id: null,
  }])
  assert.equal(await reverseCommissionForInvoice(none.env, '', 'pi_missing'), false)
  assert.equal(none.rows[0].status, 'available')
  assert.equal(none.ledger.length, 0)

  const both = commissionDb([
    {
      id: 'c_a', status: 'available', representative_id: 'r1', amount_cents: 300,
      stripe_invoice_id: 'in_a', stripe_payment_intent_id: 'pi_shared', stripe_transfer_id: null, payout_id: null,
    },
    {
      id: 'c_b', status: 'pending', representative_id: 'r1', amount_cents: 300,
      stripe_invoice_id: 'in_b', stripe_payment_intent_id: 'pi_shared', stripe_transfer_id: null, payout_id: null,
    },
  ])
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    assert.equal(await reverseCommissionForInvoice(both.env, '', 'pi_shared'), false)
  } finally {
    console.warn = originalWarn
  }
  assert.equal(both.rows.find((row) => row.id === 'c_a')?.status, 'available')
  assert.equal(both.rows.find((row) => row.id === 'c_b')?.status, 'pending')
  assert.equal(both.ledger.length, 0)
  assert.equal(both.statusWrites(), 0)
  assert.equal(warnings.length, 1)
  assert.match(String(warnings[0][0]), /ambiguous payment_intent commission match/)
  assert.equal(warnings[0][1], 2)
  assert.equal(JSON.stringify(warnings).includes('pi_shared'), false)
})

test('a refund cannot attach to an unrelated commission', async () => {
  assert.equal(invoiceIdFromInvoicePayments({
    has_more: false,
    data: [
      { invoice: 'in_a', payment: { type: 'payment_intent', payment_intent: 'pi_a' } },
      { invoice: 'in_b', payment: { type: 'payment_intent', payment_intent: 'pi_a' } },
    ],
  }, 'pi_a'), null)
  assert.equal(invoiceIdFromInvoicePayments({ has_more: true, data: payments('in_only', 'pi_only').data }, 'pi_only'), null)
  const db = commissionDb([{
    id: 'c_real', status: 'available', representative_id: 'r1', amount_cents: 300,
    stripe_invoice_id: 'in_real', stripe_payment_intent_id: null, stripe_transfer_id: null, payout_id: null,
  }])
  const link = await resolveRefundCommissionLink(
    { invoice: null, payment_intent: 'pi_real' },
    async () => null,
  )
  assert.equal(link.invoiceId, '')
  assert.equal(await reverseCommissionForInvoice(db.env, link.invoiceId, link.paymentIntentId), false)
  assert.equal(db.rows[0].status, 'available')
  assert.equal(db.ledger.length, 0)
})

test('invoice shaping reads a Basil payment intent without storing the client secret', () => {
  const shaped = shapeInvoiceForCommission({
    id: 'in_basil',
    amount_paid: 999,
    payment_intent: null,
    payments: payments('in_basil', 'pi_from_payment'),
    parent: { subscription_details: { subscription: 'sub_1' } },
  })
  assert.equal(shaped.paymentIntentId, 'pi_from_payment')
  assert.equal(shaped.subscriptionId, 'sub_1')
  const ambiguous = shapeInvoiceForCommission({
    id: 'in_many',
    amount_paid: 999,
    payment_intent: null,
    payments: {
      data: [
        { payment: { type: 'payment_intent', payment_intent: 'pi_one' } },
        { payment: { type: 'payment_intent', payment_intent: 'pi_two' } },
      ],
    },
    confirmation_secret: { client_secret: 'pi_secret_fallback_secret_abc' },
  })
  assert.equal(ambiguous.paymentIntentId, null)
  const fromSecret = shapeInvoiceForCommission({
    id: 'in_secret',
    amount_paid: 999,
    payment_intent: null,
    confirmation_secret: { client_secret: 'pi_3AbcDef_secret_notstored' },
  })
  assert.equal(fromSecret.paymentIntentId, 'pi_3AbcDef')
  assert.equal(JSON.stringify(fromSecret).includes('notstored'), false)
})

test('invoice payment lookup asks Stripe only for that PaymentIntent', async () => {
  const original = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = async (input) => {
    urls.push(String(input))
    return new Response(JSON.stringify(payments('in_lookup', 'pi_lookup')), { status: 200 })
  }
  try {
    const missed = await lookupInvoiceIdForPaymentIntent({ STRIPE_SECRET_KEY: '' } as any, 'pi_lookup')
    assert.equal(missed, null)
    assert.equal(urls.length, 0)
    const found = await lookupInvoiceIdForPaymentIntent(
      { STRIPE_SECRET_KEY: 'sk_test_fixture', WORKER_ENV: 'local' } as any,
      'pi_lookup',
    )
    assert.equal(found, 'in_lookup')
    assert.match(urls[0], /\/v1\/invoice_payments\?/)
    assert.match(urls[0], /payment%5Bpayment_intent%5D=pi_lookup/)
    assert.equal(urls[0].includes('sk_test_fixture'), false)
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 500 })
    await assert.rejects(
      () => lookupInvoiceIdForPaymentIntent(
        { STRIPE_SECRET_KEY: 'sk_test_fixture', WORKER_ENV: 'local' } as any,
        'pi_lookup',
      ),
      /invoice payment lookup failed \(500\)/,
    )
  } finally {
    globalThis.fetch = original
  }
})
