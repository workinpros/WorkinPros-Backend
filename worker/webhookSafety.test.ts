import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { billingRouter } from './routes/billing'
import { webhookEventLivemodeAllowed } from './services/stripe'

const SECRET = 'whsec_webhook_safety_fixture'
const workerDir = path.dirname(fileURLToPath(import.meta.url))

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
    CREATE TABLE billing_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      stripe_event_id TEXT UNIQUE,
      type TEXT NOT NULL,
      amount_cents INTEGER,
      payload TEXT,
      created_at TEXT
    );
    CREATE TABLE representative_commissions (
      id TEXT PRIMARY KEY,
      representative_id TEXT NOT NULL,
      service_provider_id TEXT NOT NULL,
      stripe_invoice_id TEXT NOT NULL UNIQUE,
      stripe_payment_intent_id TEXT,
      stripe_transfer_id TEXT,
      amount_cents INTEGER NOT NULL,
      platform_amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      payout_id TEXT,
      reversed_at TEXT,
      paid_at TEXT,
      payment_period_id TEXT,
      dispute_id TEXT,
      frozen_at TEXT
    );
    CREATE TABLE representative_payouts (
      id TEXT PRIMARY KEY,
      representative_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      stripe_transfer_id TEXT,
      submitted_at TEXT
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
    CREATE TABLE booking_payments (
      booking_id TEXT PRIMARY KEY,
      stripe_payment_intent_id TEXT,
      amount_cents INTEGER,
      platform_fee_cents INTEGER,
      status TEXT,
      charge_status TEXT,
      payout_status TEXT,
      refunded_at TEXT
    );
  `)
  return sqlite
}

function seedCommission(sqlite: DatabaseSync, status: string, payoutId: string | null = null) {
  sqlite.prepare(
    `INSERT INTO representative_commissions (
       id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
       stripe_transfer_id, amount_cents, platform_amount_cents, status, payout_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('comm_1', 'rep_1', 'pro_1', 'in_known', 'pi_known', null, 300, 699, status, payoutId)
}

function seedPayout(sqlite: DatabaseSync) {
  sqlite.prepare(
    `INSERT INTO representative_payouts (id, representative_id, amount_cents, status, stripe_transfer_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('pay_1', 'rep_1', 300, 'paid', 'tr_keep')
}

function commission(sqlite: DatabaseSync) {
  return sqlite.prepare(
    'SELECT status, payout_id, stripe_transfer_id, amount_cents FROM representative_commissions WHERE id = ?',
  ).get('comm_1') as { status: string; payout_id: string | null; stripe_transfer_id: string | null; amount_cents: number }
}

function payout(sqlite: DatabaseSync) {
  return sqlite.prepare(
    'SELECT status, amount_cents, stripe_transfer_id FROM representative_payouts WHERE id = ?',
  ).get('pay_1') as { status: string; amount_cents: number; stripe_transfer_id: string } | undefined
}

function ledger(sqlite: DatabaseSync) {
  return sqlite.prepare(
    'SELECT action, idempotency_key FROM representative_ledger_events ORDER BY action',
  ).all() as Array<{ action: string; idempotency_key: string }>
}

function billingCount(sqlite: DatabaseSync) {
  return (sqlite.prepare('SELECT COUNT(*) AS n FROM billing_events').get() as { n: number }).n
}

async function signedPayload(body: unknown) {
  const payload = JSON.stringify(body)
  const timestamp = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const raw = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${payload}`))
  const signature = [...new Uint8Array(raw)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return { payload, header: `t=${timestamp},v1=${signature}` }
}

async function postEvent(env: Record<string, unknown>, body: unknown) {
  const { payload, header } = await signedPayload(body)
  const res = await billingRouter.request('/webhooks/stripe', {
    method: 'POST',
    headers: { 'Stripe-Signature': header, 'Content-Type': 'application/json' },
    body: payload,
  }, env as any)
  const json = await res.json() as { received?: boolean; ignored?: string; duplicate?: boolean; error?: string }
  return { status: res.status, json }
}

function chargeRefund(id: string, livemode: boolean, amountRefunded: number, refunded: boolean) {
  return {
    id,
    type: 'charge.refunded',
    livemode,
    data: {
      object: {
        id: 'ch_known',
        object: 'charge',
        payment_intent: 'pi_known',
        invoice: 'in_known',
        amount: 999,
        amount_refunded: amountRefunded,
        refunded,
      },
    },
  }
}

test('webhook livemode gate follows the Worker Stripe secret', () => {
  const testWorker = { WORKER_ENV: 'local', STRIPE_SECRET_KEY: 'sk_test_fixture' }
  const liveWorker = { WORKER_ENV: 'production', STRIPE_SECRET_KEY: 'sk_live_fixture' }
  assert.equal(webhookEventLivemodeAllowed(testWorker as any, false), true)
  assert.equal(webhookEventLivemodeAllowed(testWorker as any, true), false)
  assert.equal(webhookEventLivemodeAllowed(liveWorker as any, true), true)
  assert.equal(webhookEventLivemodeAllowed(liveWorker as any, false), false)
  assert.equal(webhookEventLivemodeAllowed({ WORKER_ENV: 'production', STRIPE_SECRET_KEY: 'sk_test_fixture' } as any, false), false)
  assert.equal(webhookEventLivemodeAllowed({ WORKER_ENV: 'local', STRIPE_SECRET_KEY: 'sk_live_fixture' } as any, true), false)
  assert.equal(webhookEventLivemodeAllowed(testWorker as any, 'false'), false)
  assert.equal(webhookEventLivemodeAllowed(liveWorker as any, undefined), false)
})

test('Stripe webhook livemode and dispute safety', async (t) => {
  await t.test('A. TEST worker accepts livemode false and still reverses one full refund', async () => {
    const sqlite = openDb()
    seedCommission(sqlite, 'pending')
    const env = {
      WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: 'sk_test_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: d1(sqlite),
    }
    const event = chargeRefund('evt_refund_pending', false, 999, true)
    const first = await postEvent(env, event)
    assert.equal(first.status, 200)
    assert.equal(first.json.received, true)
    assert.equal(first.json.ignored, undefined)
    assert.equal(commission(sqlite).status, 'reversed')
    assert.deepEqual(ledger(sqlite).map((row) => row.action), ['commission_reversed'])
    assert.equal(ledger(sqlite)[0].idempotency_key, 'comm-reverse:comm_1')
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_payouts').get() as { n: number }).n, 0)

    const again = await postEvent(env, event)
    assert.equal(again.status, 200)
    assert.equal(again.json.duplicate, true)
    assert.equal(billingCount(sqlite), 1)
    assert.equal(ledger(sqlite).length, 1)
    assert.equal(commission(sqlite).status, 'reversed')
    sqlite.close()
  })

  await t.test('B. TEST worker ignores livemode true before any financial write', async () => {
    let prepares = 0
    const env = {
      WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: 'sk_test_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: {
        prepare() {
          prepares += 1
          throw new Error('financial write')
        },
      },
    }
    const result = await postEvent(env, {
      id: 'evt_live_on_test',
      type: 'invoice.paid',
      livemode: true,
      data: {
        object: {
          id: 'in_should_not',
          amount_paid: 999,
          payment_intent: 'pi_should_not',
          parent: { subscription_details: { subscription: 'sub_should_not' } },
        },
      },
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.ignored, 'livemode')
    assert.equal(result.json.duplicate, undefined)
    assert.equal(prepares, 0)
  })

  await t.test('C. production mode accepts livemode true without calling Stripe', async () => {
    const sqlite = openDb()
    const calls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = async (input) => {
      calls.push(String(input))
      throw new Error('stripe api must not be called')
    }
    try {
      const result = await postEvent({
        WORKER_ENV: 'production',
        STRIPE_SECRET_KEY: 'sk_live_fixture',
        STRIPE_WEBHOOK_SECRET: SECRET,
        DB: d1(sqlite),
      }, {
        id: 'evt_live_ok',
        type: 'payment_intent.succeeded',
        livemode: true,
        data: { object: { id: 'pi_retired', metadata: { type: 'job_payment' } } },
      })
      assert.equal(result.status, 200)
      assert.equal(result.json.received, true)
      assert.equal(result.json.ignored, undefined)
      assert.equal(billingCount(sqlite), 1)
      assert.equal(ledger(sqlite).length, 0)
      assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_commissions').get() as { n: number }).n, 0)
      assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM representative_payouts').get() as { n: number }).n, 0)
      assert.equal(calls.length, 0)
    } finally {
      globalThis.fetch = original
      sqlite.close()
    }
  })

  await t.test('D. production mode ignores livemode false before any financial write', async () => {
    let prepares = 0
    const result = await postEvent({
      WORKER_ENV: 'production',
      STRIPE_SECRET_KEY: 'sk_live_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: {
        prepare() {
          prepares += 1
          throw new Error('financial write')
        },
      },
    }, chargeRefund('evt_test_on_live', false, 999, true))
    assert.equal(result.status, 200)
    assert.equal(result.json.ignored, 'livemode')
    assert.equal(prepares, 0)
  })

  await t.test('E. charge.dispute.created does not reverse a commission the PaymentIntent could resolve', async () => {
    const sqlite = openDb()
    seedCommission(sqlite, 'available', 'pay_1')
    seedPayout(sqlite)
    const calls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = async (input) => {
      calls.push(String(input))
      return new Response(JSON.stringify({
        has_more: false,
        data: [{
          invoice: 'in_known',
          payment: { type: 'payment_intent', payment_intent: 'pi_known' },
        }],
      }), { status: 200 })
    }
    try {
      const result = await postEvent({
        WORKER_ENV: 'local',
        STRIPE_SECRET_KEY: 'sk_test_fixture',
        STRIPE_WEBHOOK_SECRET: SECRET,
        DB: d1(sqlite),
      }, {
        id: 'evt_dispute',
        type: 'charge.dispute.created',
        livemode: false,
        data: {
          object: {
            id: 'du_known',
            object: 'dispute',
            amount: 999,
            charge: 'ch_known',
            payment_intent: 'pi_known',
          },
        },
      })
      assert.equal(result.status, 200)
      assert.equal(result.json.received, true)
      assert.equal(result.json.ignored, undefined)
      assert.equal(billingCount(sqlite), 1)
      assert.equal(commission(sqlite).status, 'available')
      assert.equal(commission(sqlite).payout_id, 'pay_1')
      assert.equal(commission(sqlite).amount_cents, 300)
      assert.equal(payout(sqlite)?.status, 'paid')
      assert.equal(payout(sqlite)?.stripe_transfer_id, 'tr_keep')
      assert.equal(payout(sqlite)?.amount_cents, 300)
      assert.equal(ledger(sqlite).length, 0)
      assert.equal(calls.length, 0)
    } finally {
      globalThis.fetch = original
      sqlite.close()
    }
  })

  await t.test('full refund after payout writes one refund_after_payout and leaves the payout paid', async () => {
    const sqlite = openDb()
    seedCommission(sqlite, 'paid', 'pay_1')
    seedPayout(sqlite)
    const env = {
      WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: 'sk_test_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: d1(sqlite),
    }
    const event = chargeRefund('evt_refund_paid', false, 999, true)
    const first = await postEvent(env, event)
    assert.equal(first.status, 200)
    assert.equal(first.json.received, true)
    assert.equal(commission(sqlite).status, 'paid')
    assert.equal(payout(sqlite)?.status, 'paid')
    assert.equal(payout(sqlite)?.stripe_transfer_id, 'tr_keep')
    const rows = ledger(sqlite)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].action, 'refund_after_payout')
    assert.equal(rows[0].idempotency_key, 'comm-refund-after-payout:comm_1')
    const again = await postEvent(env, event)
    assert.equal(again.json.duplicate, true)
    assert.equal(billingCount(sqlite), 1)
    assert.equal(ledger(sqlite).length, 1)
    sqlite.close()
  })

  await t.test('full refund with an invoice and a null PaymentIntent still reverses', async () => {
    const sqlite = openDb()
    sqlite.prepare(
      `INSERT INTO representative_commissions (
         id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
         stripe_transfer_id, amount_cents, platform_amount_cents, status, payout_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('comm_direct', 'rep_1', 'pro_1', 'in_direct', null, null, 300, 699, 'available', null)
    const calls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = async (input) => {
      calls.push(String(input))
      throw new Error('stripe lookup must not run when Charge.invoice is present')
    }
    try {
      const result = await postEvent({
        WORKER_ENV: 'local',
        STRIPE_SECRET_KEY: 'sk_test_fixture',
        STRIPE_WEBHOOK_SECRET: SECRET,
        DB: d1(sqlite),
      }, {
        id: 'evt_invoice_only',
        type: 'charge.refunded',
        livemode: false,
        data: {
          object: {
            id: 'ch_direct',
            object: 'charge',
            invoice: 'in_direct',
            payment_intent: null,
            amount: 999,
            amount_refunded: 999,
            refunded: true,
          },
        },
      })
      assert.equal(result.status, 200)
      assert.equal(result.json.received, true)
      const row = sqlite.prepare(
        'SELECT status FROM representative_commissions WHERE id = ?',
      ).get('comm_direct') as { status: string }
      assert.equal(row.status, 'reversed')
      assert.equal(ledger(sqlite).length, 1)
      assert.equal(ledger(sqlite)[0].action, 'commission_reversed')
      assert.equal(ledger(sqlite)[0].idempotency_key, 'comm-reverse:comm_direct')
      assert.equal(calls.length, 0)
    } finally {
      globalThis.fetch = original
      sqlite.close()
    }
  })

  await t.test('a refund with neither invoice nor PaymentIntent does not guess', async () => {
    const sqlite = openDb()
    seedCommission(sqlite, 'available')
    const result = await postEvent({
      WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: 'sk_test_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: d1(sqlite),
    }, {
      id: 'evt_no_link',
      type: 'charge.refunded',
      livemode: false,
      data: {
        object: {
          id: 'ch_none',
          object: 'charge',
          invoice: null,
          payment_intent: null,
          amount: 999,
          amount_refunded: 999,
          refunded: true,
        },
      },
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.received, true)
    assert.equal(commission(sqlite).status, 'available')
    assert.equal(ledger(sqlite).length, 0)
    sqlite.close()
  })

  await t.test('a partial refund with an invoice and a null PaymentIntent does not reverse', async () => {
    const sqlite = openDb()
    sqlite.prepare(
      `INSERT INTO representative_commissions (
         id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
         stripe_transfer_id, amount_cents, platform_amount_cents, status, payout_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('comm_partial', 'rep_1', 'pro_1', 'in_partial', null, null, 300, 699, 'pending', null)
    const result = await postEvent({
      WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: 'sk_test_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: d1(sqlite),
    }, {
      id: 'evt_partial_invoice',
      type: 'charge.refunded',
      livemode: false,
      data: {
        object: {
          id: 'ch_partial',
          invoice: 'in_partial',
          payment_intent: null,
          amount: 999,
          amount_refunded: 50,
          refunded: false,
        },
      },
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.received, true)
    const row = sqlite.prepare('SELECT status FROM representative_commissions WHERE id = ?').get('comm_partial') as { status: string }
    assert.equal(row.status, 'pending')
    assert.equal(ledger(sqlite).length, 0)
    sqlite.close()
  })

  await t.test('partial refund does not change the commission', async () => {
    const sqlite = openDb()
    seedCommission(sqlite, 'available')
    const result = await postEvent({
      WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: 'sk_test_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: d1(sqlite),
    }, chargeRefund('evt_partial', false, 50, false))
    assert.equal(result.status, 200)
    assert.equal(result.json.received, true)
    assert.equal(result.json.ignored, undefined)
    assert.equal(billingCount(sqlite), 1)
    assert.equal(commission(sqlite).status, 'available')
    assert.equal(ledger(sqlite).length, 0)
    sqlite.close()
  })

  await t.test('a bad signature is still rejected before the livemode gate', async () => {
    let prepares = 0
    const res = await billingRouter.request('/webhooks/stripe', {
      method: 'POST',
      headers: { 'Stripe-Signature': 't=1,v1=deadbeef' },
      body: JSON.stringify(chargeRefund('evt_bad_sig', false, 999, true)),
    }, {
      WORKER_ENV: 'local',
      STRIPE_SECRET_KEY: 'sk_test_fixture',
      STRIPE_WEBHOOK_SECRET: SECRET,
      DB: {
        prepare() {
          prepares += 1
          throw new Error('financial write')
        },
      },
    } as any)
    assert.equal(res.status, 400)
    assert.equal(prepares, 0)
  })
})

test('production request paths cannot install a process-local fake clock', () => {
  assert.equal(existsSync(path.join(workerDir, 'services/serverClock.ts')), false)
  const release = readFileSync(path.join(workerDir, 'services/repCommission.ts'), 'utf8')
  assert.match(release, /now: Date = new Date\(\)/)
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (name.endsWith('.ts') && !name.endsWith('.test.ts')) files.push(full)
    }
  }
  walk(workerDir)
  const banned = /useServerClockForTests|serverNow\b|serverClock/
  for (const file of files) {
    assert.equal(banned.test(readFileSync(file, 'utf8')), false, file)
  }
})
