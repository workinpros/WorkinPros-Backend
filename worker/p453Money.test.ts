// p453 (Dec 17 audit, Batch 2 — money): behavior tests for the four
// highest-risk money findings. Each test FAILS on the pre-p453 code and
// passes after the p453 patch scripts are applied:
//
//   212  /billing/subscribe must cancel a past_due Stripe subscription
//        before Checkout mints a second one (double charge).
//   214  invoice.paid arriving BEFORE checkout.session.completed must
//        still land the first payment's history + affiliate commission.
//   216  A held signup whose email code expired after 10 minutes (but
//        whose 24-hour hold is alive) must still finish after paying.
//   227  Banning (and suspending) a member must stop their billing.
//
// Full migration chain + real routers + a mocked Stripe API, in the
// style of dec16Safety.test.ts / p411StripeMoney.test.ts. No network,
// no real money.
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { insertRepresentative, upsertSubscription } from './db/queries'
import { adminRouter } from './routes/admin'
import { authRouter } from './routes/auth'
import { billingRouter } from './routes/billing'

// ── in-memory D1 over node:sqlite, full migration chain ────────────────
function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: SQLInputValue[]) => ({
        sql, args,
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes ?? 0) } } },
        async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...args) } },
      })
      return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      return stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes ?? 0) } }))
    },
  }
}

function fresh() {
  const sqlite = new DatabaseSync(':memory:')
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
  }
  return { sqlite, db: d1(sqlite) as unknown as D1Database }
}

const NOW_S = Math.floor(Date.now() / 1000)
const DAY_S = 86_400
const iso = (ms: number) => new Date(ms).toISOString()

function envFor(db: D1Database) {
  return {
    DB: db,
    WORKER_ENV: 'staging',
    PUBLIC_ORIGIN: 'http://localhost',
    STRIPE_SECRET_KEY: 'sk_' + 'test_p453_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_p453_fixture',
    STRIPE_PRICE_PRO: 'price_monthly',
    STRIPE_PRICE_REALTOR: 'price_realtor',
  } as any
}

async function seedUser(
  sqlite: DatabaseSync, id: string, role: string,
  over: { referredBy?: string } = {},
) {
  const now = iso(Date.now())
  sqlite.prepare(
    'INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, referred_by_representative_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, role, id + '@example.com', 'x', 'x', 'Person ' + id, 'active', over.referredBy ?? null, now)
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('s-' + id, id, await hashToken('sess-' + id), iso(Date.now() + DAY_S * 1000), now)
}
const auth = (id: string) => ({ headers: { Authorization: 'Bearer sess-' + id } })
const jsonReq = (id: string, method: string, body?: unknown, ip = '203.0.113.7') => ({
  method,
  headers: { ...auth(id).headers, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
  body: body === undefined ? undefined : JSON.stringify(body),
})

// ── mocked Stripe ───────────────────────────────────────────────────────
type Call = { method: string; path: string; params: URLSearchParams }
async function withStripe(
  handler: (call: Call) => { status?: number; body: any } | null,
  run: (calls: Call[]) => Promise<void>,
) {
  const calls: Call[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input: any, init: any = {}) => {
    const url = String(input)
    if (!url.startsWith('https://api.stripe.com/v1/')) {
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const call: Call = {
      method: init.method ?? 'GET',
      path: url.slice('https://api.stripe.com/v1/'.length).split('?')[0],
      params: new URLSearchParams(init.body ?? ''),
    }
    calls.push(call)
    const res = handler(call)
    assert.ok(res, `unexpected Stripe call ${call.method} ${call.path}`)
    return new Response(JSON.stringify(res!.body), {
      status: res!.status ?? 200, headers: { 'Content-Type': 'application/json' },
    })
  }
  try { await run(calls) } finally { globalThis.fetch = original }
}

const priceBody = (amount: number, interval: string) => ({
  id: 'price_x', unit_amount: amount, currency: 'usd', active: true, recurring: { interval },
})
function subBody(over: any = {}) {
  return {
    id: 'sub_x', status: 'active', cancel_at_period_end: false, customer: 'cus_1',
    items: { data: [{ id: 'si_1', price: { id: 'price_monthly' }, current_period_end: NOW_S + 20 * DAY_S }] },
    latest_invoice: { id: 'in_1', amount_paid: 999 },
    ...over,
  }
}

// ── 212 ─────────────────────────────────────────────────────────────────
test('212: subscribe closes a past_due Stripe subscription before creating Checkout', async () => {
  const { sqlite, db } = fresh()
  const env = envFor(db)
  await seedUser(sqlite, 'pro212', 'pro')
  await upsertSubscription(db, {
    user_id: 'pro212', plan: 'pro_monthly', status: 'past_due',
    stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_old',
    current_period_end: iso(Date.now() - DAY_S * 1000), source: 'stripe',
  })
  await withStripe((c) => {
    if (c.method === 'GET' && c.path === 'customers/cus_1') return { body: { id: 'cus_1' } }
    if (c.method === 'GET' && c.path === 'prices/price_monthly') return { body: priceBody(999, 'month') }
    if (c.method === 'DELETE' && c.path === 'subscriptions/sub_old') return { body: { id: 'sub_old', status: 'canceled' } }
    if (c.method === 'POST' && c.path === 'checkout/sessions') return { body: { id: 'cs_1', url: 'https://checkout.example/cs_1' } }
    return null
  }, async (calls) => {
    const res = await billingRouter.request('/billing/subscribe', jsonReq('pro212', 'POST', { plan: 'pro_monthly' }), env)
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()))
    const delIdx = calls.findIndex((c) => c.method === 'DELETE' && c.path === 'subscriptions/sub_old')
    const coIdx = calls.findIndex((c) => c.method === 'POST' && c.path === 'checkout/sessions')
    assert.ok(delIdx >= 0, 'the old past_due subscription was never cancelled at Stripe — it keeps retrying beside the new one')
    assert.ok(coIdx > delIdx, 'Checkout was created before the old subscription was closed')
  })
})

// ── 214 ─────────────────────────────────────────────────────────────────
test('214: invoice.paid before checkout.session.completed still lands history + commission', async () => {
  const { sqlite, db } = fresh()
  const env = envFor(db)
  await seedUser(sqlite, 'rep214', 'homeowner')
  await insertRepresentative(db, 'rep214', 'REP453214')
  await seedUser(sqlite, 'pro214', 'pro', { referredBy: 'rep214' })
  // The checkout row exists (customer known) but carries no subscription
  // id yet — exactly the state invoice.paid finds when it wins the race.
  await upsertSubscription(db, {
    user_id: 'pro214', plan: 'pro_monthly', status: 'incomplete',
    stripe_customer_id: 'cus_1', source: 'stripe',
  })
  const invoice = {
    id: 'in_1', subscription: 'sub_1', amount_paid: 999, charge: 'ch_1',
    payment_intent: 'pi_1', billing_reason: 'subscription_create',
    lines: { data: [{ period: { start: NOW_S - 10 * DAY_S, end: NOW_S + 20 * DAY_S } }] },
  }
  const sign = (raw: string) => {
    const t = Math.floor(Date.now() / 1000)
    const v1 = createHmac('sha256', 'whsec_p453_fixture').update(`${t}.${raw}`).digest('hex')
    return `t=${t},v1=${v1}`
  }
  const postEvent = async (event: any) => {
    const raw = JSON.stringify(event)
    const res = await billingRouter.request('/webhooks/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sign(raw) },
      body: raw,
    }, env)
    assert.equal(res.status, 200, `webhook ${event.type} -> ${res.status}`)
  }
  await withStripe((c) => {
    if (c.method === 'GET' && c.path === 'subscriptions/sub_1') return { body: subBody({ id: 'sub_1' }) }
    if (c.method === 'GET' && c.path === 'invoices/in_1') return { body: invoice }
    if (c.method === 'GET' && c.path === 'charges/ch_1') {
      return { body: { id: 'ch_1', payment_method_details: { card: { fingerprint: 'fp_1' } } } }
    }
    return null
  }, async () => {
    await postEvent({ id: 'evt_inv1', type: 'invoice.paid', livemode: false, data: { object: invoice } })
    await postEvent({
      id: 'evt_cs1', type: 'checkout.session.completed', livemode: false,
      data: { object: { mode: 'subscription', subscription: 'sub_1', customer: 'cus_1' } },
    })
  })
  const history = sqlite.prepare(
    "SELECT COUNT(*) AS n FROM billing_events WHERE user_id = 'pro214' AND stripe_event_id = 'history:stripe:in_1'",
  ).get() as any
  assert.equal(history.n, 1, 'first payment missing from customer history after the out-of-order webhooks')
  const commission = sqlite.prepare(
    "SELECT COUNT(*) AS n FROM representative_commissions WHERE stripe_invoice_id = 'in_1'",
  ).get() as any
  assert.equal(commission.n, 1, 'affiliate commission for the first payment was lost')
  const period = sqlite.prepare(
    "SELECT COUNT(*) AS n FROM subscription_payment_periods WHERE external_payment_id = 'in_1'",
  ).get() as any
  assert.equal(period.n, 1, 'paid period missing from the unified ledger')
})

// ── 216 ─────────────────────────────────────────────────────────────────
test('216: a held signup paid after the 10-minute code expiry still completes', async () => {
  const { sqlite, db } = fresh()
  const env = envFor(db)
  const tokenHash = await hashToken('tok216')
  const now = Date.now()
  // Verified an hour ago; the CODE expired 50 minutes ago. The hold
  // itself is 2 hours old of its 24-hour life.
  sqlite.prepare(
    'INSERT INTO signup_codes (id, email, code_hash, token_hash, verified_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('code216', 'pro216@example.com', 'x', tokenHash, iso(now - 3_600_000), iso(now - 3_000_000))
  sqlite.prepare(
    `INSERT INTO pending_signups
       (id, email, token_hash, role, full_name, phone, password_hash, password_salt,
        created_at, expires_at, apple_link_token, legal_version, stripe_checkout_session_id, requested_plan)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'pending_216', 'pro216@example.com', tokenHash, 'pro', 'Slow Payer', null, 'x', 'x',
    iso(now - 7_200_000), iso(now + 22 * 3_600_000),
    '11111111-2222-4333-8444-555555555555', '2026-12-14', 'cs_216', 'pro_monthly',
  )
  await withStripe((c) => {
    if (c.method === 'GET' && c.path === 'checkout/sessions/cs_216') {
      return { body: {
        status: 'complete', payment_status: 'paid', subscription: 'sub_216', customer: 'cus_216',
        metadata: { pending_signup_id: 'pending_216' },
      } }
    }
    if (c.method === 'GET' && c.path === 'subscriptions/sub_216') {
      return { body: subBody({ id: 'sub_216', customer: 'cus_216', latest_invoice: 'in_216' }) }
    }
    if (c.method === 'GET' && c.path === 'invoices/in_216') {
      return { body: {
        id: 'in_216', subscription: 'sub_216', amount_paid: 999, charge: 'ch_216',
        payment_intent: 'pi_216', billing_reason: 'subscription_create',
        lines: { data: [{ period: { start: NOW_S - DAY_S, end: NOW_S + 29 * DAY_S } }] },
      } }
    }
    if (c.method === 'GET' && c.path === 'prices/price_monthly') return { body: priceBody(999, 'month') }
    if (c.method === 'GET' && c.path === 'charges/ch_216') {
      return { body: { id: 'ch_216', payment_method_details: { card: { fingerprint: 'fp_216' } } } }
    }
    return null
  }, async () => {
    const res = await authRouter.request('/complete-signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.216' },
      body: JSON.stringify({ signup_token: 'tok216', stripe_checkout_session_id: 'cs_216' }),
    }, env)
    const body = await res.json() as any
    assert.equal(res.status, 201, `paid signup refused after code expiry: ${JSON.stringify(body)}`)
    assert.ok(body.user?.id, 'account was not created')
  })
  const sub = sqlite.prepare(
    "SELECT stripe_subscription_id AS id FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = 'pro216@example.com')",
  ).get() as any
  assert.equal(sub?.id, 'sub_216', 'the paid Stripe subscription was not attached to the new account')
})

// ── 227 ─────────────────────────────────────────────────────────────────
test('227: banning a member cancels their Stripe subscription; suspending stops its renewal', async () => {
  const { sqlite, db } = fresh()
  const env = envFor(db)
  await seedUser(sqlite, 'admin227', 'admin')
  sqlite.prepare(
    'INSERT INTO admin_permissions (user_id, title, permissions, is_owner, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('admin227', 'Owner', '[]', 1, iso(Date.now()))
  await seedUser(sqlite, 'pro227', 'pro')
  await upsertSubscription(db, {
    user_id: 'pro227', plan: 'pro_monthly', status: 'active',
    stripe_customer_id: 'cus_227', stripe_subscription_id: 'sub_227',
    current_period_end: iso(Date.now() + 20 * DAY_S * 1000), source: 'stripe',
  })
  await seedUser(sqlite, 'pro227b', 'pro')
  await upsertSubscription(db, {
    user_id: 'pro227b', plan: 'pro_monthly', status: 'active',
    stripe_customer_id: 'cus_227b', stripe_subscription_id: 'sub_227b',
    current_period_end: iso(Date.now() + 20 * DAY_S * 1000), source: 'stripe',
  })
  await withStripe((c) => {
    if (c.method === 'DELETE' && c.path === 'subscriptions/sub_227') return { body: { id: 'sub_227', status: 'canceled' } }
    if (c.method === 'GET' && c.path === 'subscriptions/sub_227b') return { body: subBody({ id: 'sub_227b', schedule: null }) }
    if (c.method === 'POST' && c.path === 'subscriptions/sub_227b') return { body: subBody({ id: 'sub_227b' }) }
    return null
  }, async (calls) => {
    const ban = await adminRouter.request('/users/pro227/ban', jsonReq('admin227', 'POST', { reason: 'test' }), env)
    assert.equal(ban.status, 200, JSON.stringify(await ban.clone().json()))
    assert.ok(
      calls.some((c) => c.method === 'DELETE' && c.path === 'subscriptions/sub_227'),
      'ban never cancelled the Stripe subscription — the banned Pro keeps paying',
    )
    const row = sqlite.prepare("SELECT status FROM subscriptions WHERE user_id = 'pro227'").get() as any
    assert.equal(row.status, 'canceled', 'local membership row still active after ban')

    const suspend = await adminRouter.request('/users/pro227b/suspend', jsonReq('admin227', 'POST', { reason: 'test' }), env)
    assert.equal(suspend.status, 200, JSON.stringify(await suspend.clone().json()))
    const post = calls.find((c) => c.method === 'POST' && c.path === 'subscriptions/sub_227b')
    assert.equal(post?.params.get('cancel_at_period_end'), 'true', 'suspend never told Stripe to stop the renewal')
    const rowB = sqlite.prepare("SELECT cancel_at_period_end AS f FROM subscriptions WHERE user_id = 'pro227b'").get() as any
    assert.equal(rowB.f, 1, 'local row does not show the scheduled cancel after suspend')
  })
})
