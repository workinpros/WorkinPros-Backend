import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  billingEventSource,
  billingHistoryPageParams,
  customerBillingHistoryPage,
  stripeInvoiceIdForReceipt,
} from './services/billingHistory'

// Dec 17, 2026: full billing history + receipts, read-only. The summary
// reads the newest 50 raw rows and filters afterwards, so a long history
// with internal rows mixed in is exactly what this has to survive.

function dbOf(sqlite: DatabaseSync) {
  return { prepare(sql: string) { const st = sqlite.prepare(sql); return { bind(...a: SQLInputValue[]) { return {
    async run() { const r = st.run(...a); return { meta: { changes: Number(r.changes ?? 0) } } },
    async first<T>() { return (st.get(...a) as T | undefined) ?? null },
    async all<T>() { return { results: st.all(...a) as T[] } },
  } } } } } as unknown as D1Database
}

function fresh() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
  CREATE TABLE billing_events (id TEXT PRIMARY KEY, user_id TEXT, stripe_event_id TEXT UNIQUE,
    type TEXT, amount_cents INTEGER, payload TEXT, created_at TEXT);
  `)
  const insert = sqlite.prepare(
    'INSERT INTO billing_events (id, user_id, stripe_event_id, type, amount_cents, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  let n = 0
  const add = (user: string, key: string | null, type: string, amount: number | null, at: string) => {
    n += 1
    insert.run('row' + String(n).padStart(4, '0'), user, key, type, amount, '{"internal":true}', at)
  }
  return { sqlite, db: dbOf(sqlite), add }
}

test('page params are bounded', () => {
  assert.deepEqual(billingHistoryPageParams(undefined, undefined), { limit: 8, offset: 0 })
  assert.deepEqual(billingHistoryPageParams('20', '8'), { limit: 20, offset: 8 })
  assert.deepEqual(billingHistoryPageParams('500', '-3'), { limit: 20, offset: 0 })
  assert.deepEqual(billingHistoryPageParams('nope', 'nope'), { limit: 8, offset: 0 })
})

test('source comes from the row key, never guessed', () => {
  assert.equal(billingEventSource({ type: 'invoice.paid', stripe_event_id: 'history:stripe:in_1' }), 'stripe')
  assert.equal(billingEventSource({ type: 'subscription.active', stripe_event_id: 'history:apple:tx1' }), 'apple')
  assert.equal(billingEventSource({ type: 'subscription.active', stripe_event_id: 'history:google:tx2' }), 'google')
  assert.equal(billingEventSource({ type: 'invoice.payment_failed', stripe_event_id: 'evt_1' }), 'stripe')
  assert.equal(billingEventSource({ type: 'subscription.active', stripe_event_id: null }), null)
  assert.equal(stripeInvoiceIdForReceipt({ type: 'invoice.paid', stripe_event_id: 'history:stripe:in_abc123' }), 'in_abc123')
  assert.equal(stripeInvoiceIdForReceipt({ type: 'invoice.payment_failed', stripe_event_id: 'history:stripe:in_abc123' }), null)
  assert.equal(stripeInvoiceIdForReceipt({ type: 'subscription.active', stripe_event_id: 'history:apple:tx1' }), null)
})

test('the full history is reachable past 50 raw rows, customer rows only, own rows only', async () => {
  const { db, add } = fresh()
  // 35 customer payments with 30 newer internal rows mixed over them:
  // the summary's newest-50-raw read loses the oldest payments here.
  for (let i = 0; i < 35; i += 1) {
    const at = '2024-01-' + String((i % 28) + 1).padStart(2, '0') + 'T00:00:' + String(i).padStart(2, '0') + '.000Z'
    if (i % 7 === 0) add('u1', 'history:apple:tx' + i, 'subscription.active', 2499, at)
    else add('u1', null, 'invoice.paid', 999, at)
  }
  for (let i = 0; i < 30; i += 1) {
    const at = '2026-12-01T00:00:' + String(i).padStart(2, '0') + '.000Z'
    add('u1', null, i % 3 === 0 ? 'stub.activated' : i % 3 === 1 ? 'plan_change.scheduled' : 'subscription.cross_rail_overlap', 9999, at)
  }
  add('someone-else', 'history:stripe:in_other', 'invoice.paid', 999, '2026-12-02T00:00:00.000Z')
  const env = { DB: db, WORKER_ENV: 'local' } as any

  const seen: any[] = []
  let offset: number | null = 0
  let limit = 8
  let pages = 0
  while (offset !== null) {
    const page: any = await customerBillingHistoryPage(env, 'u1', limit, offset)
    assert.equal(page.total, 35)
    seen.push(...page.history)
    offset = page.next_offset
    limit = 20
    pages += 1
    assert.ok(pages < 10)
  }
  assert.equal(seen.length, 35)
  assert.equal(seen.some((e) => String(e.type).startsWith('stub')), false)
  assert.equal(seen.some((e) => e.type === 'plan_change.scheduled'), false)
  assert.equal(seen.filter((e) => e.source === 'apple').length, 5)
  assert.equal(seen.filter((e) => e.source === 'stripe').length, 30)
  for (const e of seen) {
    assert.equal('id' in e, false)
    assert.equal('stripe_event_id' in e, false)
    assert.equal('payload' in e, false)
    assert.equal('hosted_invoice_url' in e, false) // no live Stripe, no invented link
  }
})

test('a receipt is the paid Stripe invoice itself; failed and Apple rows never ask', async () => {
  const { db, add } = fresh()
  add('u1', 'history:stripe:in_paid1', 'invoice.paid', 999, '2026-12-03T00:00:00.000Z')
  add('u1', 'evt_failed', 'invoice.payment_failed', 0, '2026-12-02T00:00:00.000Z')
  add('u1', 'history:apple:tx9', 'subscription.active', 2499, '2026-12-01T00:00:00.000Z')
  add('u1', 'history:stripe:in_open1', 'invoice.paid', 999, '2026-11-01T00:00:00.000Z')
  const calls: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    calls.push(url)
    const id = url.split('/').pop()
    return new Response(JSON.stringify({
      id,
      status: id === 'in_paid1' ? 'paid' : 'open',
      hosted_invoice_url: 'https://invoice.stripe.com/i/' + id,
      invoice_pdf: 'https://pay.stripe.com/invoice/' + id + '/pdf',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as any
  try {
    const env = { DB: db, WORKER_ENV: 'local', STRIPE_SECRET_KEY: 'sk_test_x' } as any
    const page: any = await customerBillingHistoryPage(env, 'u1', 20, 0)
    assert.equal(page.history[0].hosted_invoice_url, 'https://invoice.stripe.com/i/in_paid1')
    assert.equal(page.history[0].source, 'stripe')
    assert.equal('hosted_invoice_url' in page.history[1], false) // failed: a pay page is not a receipt
    assert.equal(page.history[2].source, 'apple')
    assert.equal('hosted_invoice_url' in page.history[2], false)
    assert.equal('hosted_invoice_url' in page.history[3], false) // Stripe says not paid
    assert.deepEqual(calls.sort(), [
      'https://api.stripe.com/v1/invoices/in_open1',
      'https://api.stripe.com/v1/invoices/in_paid1',
    ])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the route is a guarded, caller-scoped read and the summary is untouched', () => {
  const src = readFileSync(fileURLToPath(new URL('./routes/billing.ts', import.meta.url).href), 'utf8')
  assert.match(src, /billingRouter\.get\('\/billing\/history'/)
  assert.match(src, /customerBillingHistoryPage\(c\.env, c\.get\('userId'\), limit, offset\)/)
  // The existing /billing/* session guard is what covers it.
  assert.match(src, /billingRouter\.use\('\/billing\/\*', sessionGuard\)/)
  const service = readFileSync(fileURLToPath(new URL('./services/billingHistory.ts', import.meta.url).href), 'utf8')
  assert.doesNotMatch(service, /INSERT|UPDATE |DELETE |recordBillingEvent|upsert/)
})
