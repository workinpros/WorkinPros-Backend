#!/usr/bin/env node
/** @deprecated Job escrow / Connect payouts are retired (Stripe = subscriptions only).
 *  This script still expects the old escrow flow and will fail against current APIs
 *  (booking pay routes return 410). Prefer Messages P2P payment links for job money.
 *
 *  Historical: end-to-end escrow verification against the live API (stub-Stripe mode):
 *  Quick Job award → homeowner charged (held) → pro finishes → homeowner confirms
 *  → payout released to pro (net of platform fee) → /me/payments totals.
 *  Also: cancellation refund path and the pending_connect hold.
 *  Modeled on verify-wiring.mjs (cookie sessions + D1 grants). */

console.error(
  'verify-payments.mjs is obsolete: job escrow was removed. Stripe is subscriptions only.\n' +
  'Exiting without running. Set RUN_LEGACY_ESCROW_VERIFY=1 to force (will fail against 410 routes).',
)
if (process.env.RUN_LEGACY_ESCROW_VERIFY !== '1') process.exit(2)
import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const __filename = fileURLToPath(import.meta.url)
const PROJECT = path.dirname(path.dirname(__filename))
const BASE = process.env.SMOKE_BASE || 'https://propertypros.propertypros.workers.dev'
const ts = Date.now()
const PASS = []
const FAIL = []
const ok = (n, d = '') => { PASS.push(n); console.log(`\u2713 ${n}${d ? ' — ' + d : ''}`) }
const bad = (n, d = '') => { FAIL.push(n); console.error(`\u2717 ${n}${d ? ' — ' + d : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function d1(sql) {
  const remote = !BASE.includes('127.0.0.1') && !BASE.includes('localhost')
  const flag = remote ? '--remote' : '--local'
  const wranglerJs = path.join(PROJECT, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  execSync(`node "${wranglerJs}" d1 execute propertypros-db ${flag} --command "${sql.replace(/"/g, '\\"')}"`, {
    cwd: PROJECT, stdio: 'pipe', shell: true,
  })
}

class Client {
  constructor() { this.cookie = '' }
  async req(method, p, body) {
    const headers = { Accept: 'application/json' }
    if (body) headers['Content-Type'] = 'application/json'
    if (this.cookie) headers.Cookie = this.cookie
    const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined })
    const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const c of set) { const m = String(c).match(/pp_session=([^;]+)/); if (m) this.cookie = `pp_session=${m[1]}` }
    let data = null
    const text = await res.text()
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    return { status: res.status, data }
  }
}

function report() {
  console.log(`\n── Results: ${PASS.length} passed, ${FAIL.length} failed ──\n`)
  process.exit(FAIL.length ? 1 : 0)
}

/** Confirm a Stripe test PaymentIntent with the built-in Visa test card (needs STRIPE_SECRET_KEY). */
async function confirmTestPayment(paymentIntentId) {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key || !paymentIntentId) return false
  const body = new URLSearchParams({
    payment_method: 'pm_card_visa',
    return_url: BASE,
  })
  const res = await fetch(`https://api.stripe.com/v1/payment_intents/${paymentIntentId}/confirm`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  })
  const data = await res.json().catch(() => null)
  return res.ok && (data?.status === 'succeeded' || data?.status === 'requires_capture')
}

async function main() {
  console.log(`\nPayment/escrow verification \u2192 ${BASE}\n`)
  const homeowner = new Client()
  const pro = new Client()
  const now = new Date().toISOString()
  const end = new Date(Date.now() + 30 * 86400000).toISOString()

  // ── Actors ──────────────────────────────────────────────────────────────
  let r = await homeowner.req('POST', '/api/auth/register', {
    role: 'homeowner', email: `pay.ho.${ts}@example.com`, password: 'SmokeTest1!', full_name: 'Pay Homeowner',
  })
  if (r.status !== 201) { bad('Register homeowner', `${r.status}`); return report() }
  ok('Register homeowner')

  await sleep(1100)
  r = await pro.req('POST', '/api/auth/register', {
    role: 'pro', email: `pay.pro.${ts}@example.com`, password: 'SmokeTest1!', full_name: 'Pay Pro',
    business_name: 'Pay Plumbing', categories: ['Plumbing'], service_area_zip: '02903',
  })
  const proId = r.data?.user?.id
  if (!proId) { bad('Register pro', `${r.status} ${JSON.stringify(r.data)}`); return report() }
  ok('Register pro')
  try {
    d1(`UPDATE pro_profiles SET visibility = 'hidden' WHERE user_id = '${proId}'`)
  } catch { /* public directory also excludes this fixture name */ }
  d1(`INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, updated_at) VALUES ('${randomUUID()}', '${proId}', 'pro_monthly', 'cus_stub', 'sub_stub_pay', 'active', '${end}', 0, '${end}') ON CONFLICT(user_id) DO UPDATE SET status='active', current_period_end='${end}'`)
  d1(`INSERT INTO pro_verifications (id, user_id, tier, status, submitted_at, reviewed_at) VALUES ('${randomUUID()}', '${proId}', 1, 'approved', '${now}', '${now}') ON CONFLICT(user_id) DO UPDATE SET status='approved', reviewed_at='${now}'`)
  ok('Granted pro sub + verification via D1')

  // Pro connects payouts up front (stub onboarding completes instantly).
  r = await pro.req('POST', '/api/connect/onboard')
  r.status === 200 && r.data?.url ? ok('Pro Connect onboarding (stub)') : bad('Pro Connect onboarding', `${r.status}`)

  // ── Job 1: full happy path (award → pay → finish → complete → payout) ───
  const AMOUNT = 15000 // $150.00 → fee $15.00, pro net $135.00
  r = await homeowner.req('POST', '/api/quick-jobs', {
    category: 'Plumbing', description: 'Escrow test: fix leaking faucet', photo_keys: ['test/escrow-photo.jpg'],
  })
  const job1 = r.data?.quick_job?.id
  job1 ? ok('Post Quick Job') : bad('Post Quick Job', `${r.status} ${JSON.stringify(r.data).slice(0, 200)}`)

  r = await pro.req('POST', `/api/quick-jobs/${job1}/bids`, { amount_cents: AMOUNT, note: 'Can do today' })
  const bid1 = r.data?.bid?.id
  bid1 ? ok('Pro sends price') : bad('Pro sends price', `${r.status} ${JSON.stringify(r.data).slice(0, 200)}`)

  r = await homeowner.req('POST', `/api/quick-job-bids/${bid1}/accept`)
  const booking1 = r.data?.booking_id
  const pay1 = r.data?.payment
  booking1 ? ok('Award bid → booking') : bad('Award bid', `${r.status} ${JSON.stringify(r.data).slice(0, 300)}`)

  // With Stripe keys configured (incl. sk_test), accept returns requires_payment so the
  // homeowner sees the card popup. Without a key, stub mode still auto-captures.
  if (pay1?.requires_payment && pay1.client_secret) {
    ok('Homeowner must pay on accept (Stripe PaymentIntent)', `$${(pay1.amount_cents / 100).toFixed(2)}`)
    const confirmed = await confirmTestPayment(pay1.payment_intent_id)
    if (confirmed) {
      const conf = await homeowner.req('POST', `/api/quick-job-bids/${bid1}/accept/confirm`, {
        payment_intent_id: pay1.payment_intent_id,
      })
      conf.status === 200
        ? ok('Homeowner charged on accept (test card confirmed)', `$${(pay1.amount_cents / 100).toFixed(2)}`)
        : bad('Confirm payment after test card', `${conf.status} ${JSON.stringify(conf.data).slice(0, 200)}`)
    } else {
      bad('Confirm test PaymentIntent', 'Set STRIPE_SECRET_KEY in the shell to auto-confirm sk_test intents')
      return report()
    }
  } else if (pay1?.captured && pay1.amount_cents === AMOUNT) {
    ok('Homeowner charged on accept (stub-captured)', `$${(pay1.amount_cents / 100).toFixed(2)}`)
  } else {
    bad('Homeowner charged on accept', JSON.stringify(pay1))
  }

  r = await homeowner.req('GET', `/api/bookings/${booking1}/payment`)
  r.data?.paid && r.data?.payment?.payout_status === 'held'
    ? ok('Funds held in escrow', `charge=${r.data.payment.charge_status} payout=${r.data.payment.payout_status}`)
    : bad('Funds held in escrow', JSON.stringify(r.data))

  // Homeowner cannot complete before the pro marks finished.
  r = await homeowner.req('POST', `/api/bookings/${booking1}/complete`)
  r.status === 409 ? ok('Complete blocked until pro finishes') : bad('Complete blocked until pro finishes', `${r.status}`)

  r = await pro.req('POST', `/api/bookings/${booking1}/finish`)
  r.status === 200 ? ok('Pro marks job finished') : bad('Pro marks job finished', `${r.status}`)

  r = await homeowner.req('POST', `/api/bookings/${booking1}/complete`)
  r.status === 200 ? ok('Homeowner confirms completion') : bad('Homeowner confirms completion', `${r.status} ${JSON.stringify(r.data)}`)

  r = await homeowner.req('GET', `/api/bookings/${booking1}/payment`)
  r.data?.payment?.payout_status === 'released'
    ? ok('Payout released to pro after both sides complete')
    : bad('Payout released', JSON.stringify(r.data))

  r = await pro.req('GET', '/api/me/payments')
  const net = AMOUNT - Math.round(AMOUNT * 0.10)
  r.data?.totals?.released_cents === net
    ? ok('Pro earnings show released payout (net of 10% fee)', `$${(net / 100).toFixed(2)}`)
    : bad('Pro earnings released total', JSON.stringify(r.data?.totals))

  // ── Job 2: cancellation → homeowner refunded ────────────────────────────
  await sleep(1100)
  r = await homeowner.req('POST', '/api/quick-jobs', {
    category: 'Plumbing', description: 'Escrow test: cancel/refund path', photo_keys: ['test/escrow-photo-2.jpg'],
  })
  const job2 = r.data?.quick_job?.id
  r = await pro.req('POST', `/api/quick-jobs/${job2}/bids`, { amount_cents: 8000 })
  const bid2 = r.data?.bid?.id
  r = await homeowner.req('POST', `/api/quick-job-bids/${bid2}/accept`)
  const booking2 = r.data?.booking_id
  let job2Paid = !!(booking2 && r.data?.payment?.captured)
  if (booking2 && r.data?.payment?.requires_payment) {
    const confirmed = await confirmTestPayment(r.data.payment.payment_intent_id)
    if (confirmed) {
      const conf = await homeowner.req('POST', `/api/quick-job-bids/${bid2}/accept/confirm`, {
        payment_intent_id: r.data.payment.payment_intent_id,
      })
      job2Paid = conf.status === 200
    }
  }
  job2Paid ? ok('Job 2 awarded + charged') : bad('Job 2 awarded + charged', JSON.stringify(r.data).slice(0, 300))

  r = await homeowner.req('POST', `/api/bookings/${booking2}/cancel`, { reason: 'Changed my mind' })
  r.status === 200 && r.data?.refunded
    ? ok('Cancel refunds the homeowner', `$${(r.data.refund_cents / 100).toFixed(2)}`)
    : bad('Cancel refunds the homeowner', `${r.status} ${JSON.stringify(r.data)}`)

  r = await homeowner.req('GET', `/api/bookings/${booking2}/payment`)
  r.data?.payment?.charge_status === 'refunded'
    ? ok('Payment marked refunded')
    : bad('Payment marked refunded', JSON.stringify(r.data))

  // Quote flow still returns a payment block (regression guard).
  r = await homeowner.req('GET', '/api/me/payments')
  const paid = r.data?.totals?.paid_cents
  typeof paid === 'number' ? ok('Homeowner payment summary', `paid=$${(paid / 100).toFixed(2)} refunded=$${((r.data.totals.refunded_cents || 0) / 100).toFixed(2)}`)
    : bad('Homeowner payment summary', JSON.stringify(r.data))

  report()
}

main().catch((e) => { console.error(e); process.exit(1) })
