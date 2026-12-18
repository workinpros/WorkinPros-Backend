import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { requireRole } from './middleware/requireRole'
import { payoutPendingCommissions } from './services/repCommission'
import { classifyAffiliateTransferFailure, transferToConnectAccount } from './services/stripe'
import {
  AFFILIATE_HOLD_DAYS,
  applyRelease,
  newPendingCommissionHold,
  walletBucket,
} from './services/affiliateLedger'
import { REP_COMMISSION_CENTS } from './services/representative'
import {
  AFFILIATE_WITHDRAW_USER_ERRORS,
  affiliateTransferIdempotencyKey,
  clientTriedToSetWithdrawal,
  serverWithdrawalCents,
  withdrawButtonEnabled,
  withdrawalSubmittedMessage,
} from './services/affiliatePayoutAccount'
import { syncAffiliatePayoutFromTransfer, withdrawAffiliateAvailable } from './services/affiliateWithdraw'

test('logged-out users cannot reach affiliate withdrawal', async () => {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.use('/withdraw', async (c, next) => {
    if (!c.get('userId')) return c.json({ error: 'Not authenticated' }, 401)
    await next()
  }, requireRole('representative'))
  app.post('/withdraw', (c) => c.json({ ok: true }))
  const res = await app.request('/withdraw', { method: 'POST' })
  assert.equal(res.status, 401)
})

test('homeowner, pro, and realtor cannot withdraw affiliate balance', async () => {
  for (const role of ['homeowner', 'pro', 'realtor'] as const) {
    const app = new Hono<{ Bindings: Env; Variables: Vars }>()
    app.use('/withdraw', async (c, next) => {
      c.set('userId', `${role}-1`)
      c.set('role', role)
      await next()
    }, requireRole('representative'))
    app.post('/withdraw', (c) => c.json({ ok: true }))
    const res = await app.request('/withdraw', { method: 'POST' })
    assert.equal(res.status, 403, role)
  }
})

test('representative role is allowed through the withdraw guard', async () => {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.use('/withdraw', async (c, next) => {
    c.set('userId', 'rep-1')
    c.set('role', 'representative')
    await next()
  }, requireRole('representative'))
  app.post('/withdraw', (c) => c.json({ ok: true, amount_cents: 4500 }))
  const res = await app.request('/withdraw', { method: 'POST' })
  assert.equal(res.status, 200)
  const body = await res.json() as { ok: boolean }
  assert.equal(body.ok, true)
})

test('client withdrawal amount is ignored; server cents win', () => {
  assert.equal(serverWithdrawalCents(300, { amount: 999999, amount_cents: 50 }), 300)
  assert.equal(serverWithdrawalCents(0, { amount: 300 }), 0)
  assert.equal(clientTriedToSetWithdrawal({ amount_cents: 9999, stripe_account_id: 'acct_x' }), true)
  // Locked terms (Nov 2026): withdrawals need at least $15 available.
  assert.equal(withdrawButtonEnabled({ connected: true, availableCents: 300 }), false)
  assert.equal(withdrawButtonEnabled({ connected: true, availableCents: 1499 }), false)
  assert.equal(withdrawButtonEnabled({ connected: true, availableCents: 1500 }), true)
  assert.equal(withdrawButtonEnabled({ connected: false, availableCents: 300 }), false)
  assert.equal(withdrawButtonEnabled({ connected: true, availableCents: 0 }), false)
  assert.equal(withdrawalSubmittedMessage(1200), '$12.00 withdrawal submitted.')
  assert.equal(affiliateTransferIdempotencyKey('pay_1'), 'aff-withdraw-pay_1')
})

test('Phase 3 does not change the $3 / 30-day hold', () => {
  assert.equal(REP_COMMISSION_CENTS, 300)
  assert.equal(AFFILIATE_HOLD_DAYS, 30)
  const hold = newPendingCommissionHold('2026-09-01T00:00:00.000Z')
  assert.equal(hold.status, 'pending')
  assert.equal(walletBucket({ status: hold.status, release_at: hold.releaseAt }, Date.parse('2026-09-15T00:00:00.000Z')), 'pending')
  assert.equal(applyRelease({ status: 'pending', release_at: hold.releaseAt }, Date.parse('2026-09-15T00:00:00.000Z')).changed, false)
})

function mockDb(state: {
  rep: any
  commissions: any[]
  payouts: any[]
  reps?: any[]
}) {
  const ledger: any[] = []
  const items: any[] = []
  const reps = state.reps || [state.rep]
  const totalsFor = (userId: string, now: string) => {
    const rows = state.commissions.filter((c) => c.representative_id === userId)
    const available = rows.reduce((n, c) => {
      if (c.status === 'available') return n + Number(c.amount_cents)
      if (c.status === 'pending' && c.release_at && c.release_at <= now) return n + Number(c.amount_cents)
      return n
    }, 0)
    const pending = rows.reduce((n, c) => {
      if (c.status === 'pending' && (!c.release_at || c.release_at > now)) return n + Number(c.amount_cents)
      return n
    }, 0)
    const paid = rows.reduce((n, c) => c.status === 'paid' ? n + Number(c.amount_cents) : n, 0)
    const reversed = rows.reduce((n, c) => (
      c.status === 'reversed' || c.status === 'canceled' ? n + Number(c.amount_cents) : n
    ), 0)
    const processing = rows.reduce((n, c) => c.status === 'processing' ? n + Number(c.amount_cents) : n, 0)
    return {
      pending_cents: pending,
      available_cents: available,
      paid_cents: paid,
      month_cents: 0,
      failed_cents: 0,
      reversed_cents: reversed,
      processing_cents: processing,
      earned_cents: pending + available + paid + processing,
    }
  }
  return {
    state,
    ledger,
    items,
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return reps.find((r) => r.user_id === args[0]) || null
                }
                if (sql.includes('AS available_cents')) {
                  const userId = String(args[args.length - 1])
                  const now = String(args[0])
                  return totalsFor(userId, now)
                }
                if (sql.includes('FROM representative_payouts') && sql.includes("status = 'processing'")) {
                  return state.payouts.find((p) => p.representative_id === args[0] && p.status === 'processing') || null
                }
                if (sql.includes('FROM representative_payouts') && sql.includes('stripe_transfer_id')) {
                  return state.payouts.find((p) => p.stripe_transfer_id === args[0]) || null
                }
                if (sql.includes('FROM representative_payouts') && sql.includes('WHERE id = ?')) {
                  if (args.length > 1) {
                    return state.payouts.find((p) => p.id === args[0] && p.representative_id === args[1]) || null
                  }
                  return state.payouts.find((p) => p.id === args[0]) || null
                }
                if (sql.includes('FROM representative_commissions') && sql.includes('status = \'pending\'')) {
                  return null
                }
                return null
              },
              async all() {
                if (sql.includes('FROM representative_commissions') && sql.includes('payout_id')) {
                  const userId = String(args[0])
                  const payoutId = String(args[1])
                  let results = state.commissions.filter((c) => c.representative_id === userId && c.payout_id === payoutId)
                  if (sql.includes("status = 'processing'")) {
                    results = results.filter((c) => c.status === 'processing')
                  }
                  if (sql.includes('failed_reason = ?')) {
                    const reason = String(args[2] ?? '')
                    results = results.filter((c) => c.failed_reason === reason)
                  }
                  return { results }
                }
                if (sql.includes('FROM representative_commissions') && sql.includes("status = 'pending'")) {
                  return { results: [] }
                }
                return { results: [] }
              },
              async run() {
                if (sql.includes('INSERT INTO representative_payouts')) {
                  state.payouts.push({
                    id: args[0],
                    representative_id: args[1],
                    amount_cents: args[2],
                    commission_count: args[3],
                    status: 'processing',
                    period_key: args[4],
                    stripe_transfer_id: null,
                    submitted_at: args[6] ?? null,
                    retry_count: 0,
                    failure_reason: null,
                  })
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('DELETE FROM representative_payout_items')) {
                  const payoutId = String(args[0])
                  const before = items.length
                  for (let i = items.length - 1; i >= 0; i--) {
                    if (items[i].payout_id === payoutId) items.splice(i, 1)
                  }
                  return { meta: { changes: before - items.length } }
                }
                if (sql.includes('INSERT INTO representative_payout_items')) {
                  if (items.some((item) => item.commission_id === args[2])) {
                    throw new Error('UNIQUE constraint failed: representative_payout_items.commission_id')
                  }
                  items.push({ id: args[0], payout_id: args[1], commission_id: args[2], amount_cents: args[3] })
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('INSERT INTO representative_ledger_events')) {
                  const idempotencyKey = String(args[8] ?? '')
                  if (ledger.some((event) => event.idempotency_key === idempotencyKey)) {
                    throw new Error('UNIQUE constraint failed: representative_ledger_events.idempotency_key')
                  }
                  ledger.push({
                    action: args[1],
                    representative_id: args[2],
                    commission_id: args[3],
                    payout_id: args[4],
                    amount_cents: args[7],
                    idempotency_key: idempotencyKey,
                  })
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('UPDATE representative_commissions') && sql.includes("SET status = 'paid'")) {
                  const userId = String(args[1])
                  const payoutId = String(args[2])
                  let n = 0
                  for (const c of state.commissions) {
                    if (c.representative_id === userId && c.payout_id === payoutId && c.status === 'processing') {
                      c.status = 'paid'
                      c.paid_at = args[0]
                      n++
                    }
                  }
                  return { meta: { changes: n } }
                }
                if (sql.includes('UPDATE representative_commissions') && sql.includes("SET status = 'available'")) {
                  const userId = String(args[0])
                  const payoutId = String(args[1])
                  for (const c of state.commissions) {
                    if (c.representative_id === userId && c.payout_id === payoutId && c.status === 'processing') {
                      c.status = 'available'
                      c.payout_id = null
                    }
                  }
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('UPDATE representative_commissions') && sql.includes("SET payout_id") && sql.includes("status = 'processing'")) {
                  const payoutId = String(args[0])
                  const userId = String(args[1])
                  const payout = state.payouts.find((row) => row.id === payoutId && row.representative_id === userId)
                  if (!payout || payout.status !== 'processing') return { meta: { changes: 0 } }
                  let n = 0
                  for (const c of state.commissions) {
                    if (c.representative_id === userId && c.status === 'available' && !c.payout_id) {
                      c.status = 'processing'
                      c.payout_id = payoutId
                      n++
                    }
                  }
                  return { meta: { changes: n } }
                }
                if (sql.includes('UPDATE representative_payouts')) {
                  const setPart = sql.split('SET')[1]?.split('WHERE')[0] || ''
                  const cols = [...setPart.matchAll(/(\w+)\s*=\s*\?/g)].map((m) => m[1])
                  const whereStatus = sql.includes('AND status = ?')
                  const payoutId = whereStatus ? args[args.length - 3] : args[args.length - 2]
                  const userId = whereStatus ? args[args.length - 2] : args[args.length - 1]
                  const requiredStatus = whereStatus ? args[args.length - 1] : null
                  const p = state.payouts.find((row) => row.id === payoutId && row.representative_id === userId)
                  if (!p) return { meta: { changes: 0 } }
                  if (requiredStatus && p.status !== requiredStatus) return { meta: { changes: 0 } }
                  cols.forEach((col, i) => {
                    (p as any)[col] = args[i]
                  })
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('UPDATE representatives')) {
                  const userId = args[args.length - 1]
                  const r = reps.find((row) => row.user_id === userId)
                  if (r && sql.includes('stripe_connect_onboarded_at')) {
                    const onboarded = args.includes(1) || args.includes('1')
                    if (onboarded) r.stripe_connect_onboarded_at = r.stripe_connect_onboarded_at || '2026-09-01T00:00:00.000Z'
                  }
                  return { meta: { changes: 1 } }
                }
                return { meta: { changes: 0 } }
              },
            }
          },
        }
      },
    },
  }
}

function onboardedBody() {
  return {
    configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } } } },
    payouts_enabled: true,
    charges_enabled: false,
    details_submitted: true,
  }
}

function stripeOnboardedFetch(posts: string[], opts?: {
  transferStatus?: number
  transferBody?: any
  throwOnTransfer?: boolean
  transfers?: Array<{ amount: string; key: string; destination: string }>
  transferStatusForCall?: (n: number) => number
  transferBodyForCall?: (n: number) => any
}) {
  let transferCalls = 0
  return (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    posts.push(`${method} ${url}`)
    if (/\/v1\/payouts/.test(url)) throw new Error('Phase 3 must not create Stripe Payouts')
    if (method === 'POST' && /\/v1\/transfers/.test(url)) {
      transferCalls += 1
      const body = String(init?.body || '')
      const key = String((init?.headers || {})['Idempotency-Key'] || '')
      const amount = decodeURIComponent((body.match(/(?:^|&)amount=([^&]+)/) || [])[1] || '')
      const destination = decodeURIComponent((body.match(/(?:^|&)destination=([^&]+)/) || [])[1] || '')
      opts?.transfers?.push({ amount, key, destination })
      if (/destination=acct_other/.test(body)) throw new Error('must not transfer to client destination')
      if (opts?.throwOnTransfer) throw new TypeError('fetch failed')
      const status = opts?.transferStatusForCall?.(transferCalls) ?? opts?.transferStatus ?? 200
      const payload = opts?.transferBodyForCall?.(transferCalls) ?? opts?.transferBody ?? { id: 'tr_live_1' }
      return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify(onboardedBody()), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as any
}

function connectedRep(id = 'rep_a', account = 'acct_mine') {
  return {
    user_id: id,
    status: 'active',
    payouts_enabled: 1,
    stripe_connect_account_id: account,
    stripe_connect_onboarded_at: '2026-09-01T00:00:00.000Z',
    bank_account_last4: '1234',
  }
}

test('withdraw sends one Transfer of available cents and ignores client amount', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts)
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c_avail', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
      { id: 'c_hold', representative_id: 'rep_a', status: 'pending', amount_cents: 1500, release_at: '2099-01-01T00:00:00.000Z', payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const first = await withdrawAffiliateAvailable(env, {
      userId: 'rep_a',
      clientBody: { amount_cents: 999999, stripe_account_id: 'acct_other', representative_id: 'rep_b' },
    })
    assert.equal(first.ok, true)
    if (first.ok) {
      assert.equal(first.amount_cents, 1500)
      assert.equal(first.commission_count, 1)
      assert.equal(first.payout_status, 'paid')
    }
    assert.equal(db.state.commissions.find((c) => c.id === 'c_avail')?.status, 'paid')
    assert.equal(db.state.commissions.find((c) => c.id === 'c_hold')?.status, 'pending')
    assert.equal(posts.filter((p) => p.startsWith('POST') && p.includes('/v1/transfers')).length, 1)
    assert.equal(posts.some((p) => /\/v1\/payouts/.test(p)), false)
    assert.equal(db.ledger.some((e) => e.action === 'commission_paid'), true)
    assert.equal(db.ledger.some((e) => e.action === 'payout_paid'), true)

    const second = await withdrawAffiliateAvailable(env, { userId: 'rep_a', clientBody: { amount: 300 } })
    assert.equal(second.ok, false)
    if (!second.ok) assert.equal(second.status, 400)
    assert.equal(posts.filter((p) => p.startsWith('POST') && p.includes('/v1/transfers')).length, 1)
  } finally {
    globalThis.fetch = orig
  }
})

test('mixed wallet withdraws only available $45 / 4500 cents', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts)
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c_hold', representative_id: 'rep_a', status: 'pending', amount_cents: 1500, release_at: '2099-01-01T00:00:00.000Z', payout_id: null },
      { id: 'c_a1', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
      { id: 'c_a2', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
      { id: 'c_a3', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
      { id: 'c_rev', representative_id: 'rep_a', status: 'reversed', amount_cents: 1500, payout_id: null },
    ],
    payouts: [],
  })
  try {
    const result = await withdrawAffiliateAvailable({
      STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB,
    } as any, { userId: 'rep_a', clientBody: {} })
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.amount_cents, 4500)
      assert.equal(result.commission_count, 3)
    }
    assert.equal(db.state.commissions.find((c) => c.id === 'c_hold')?.status, 'pending')
    assert.equal(db.state.commissions.find((c) => c.id === 'c_rev')?.status, 'reversed')
    assert.equal(db.state.commissions.filter((c) => c.status === 'paid').length, 3)
    assert.equal(db.state.commissions.filter((c) => c.status === 'available').length, 0)
    const earned = db.state.commissions
      .filter((c) => c.status !== 'reversed' && c.status !== 'canceled')
      .reduce((n, c) => n + Number(c.amount_cents), 0)
    assert.equal(earned, 6000)
  } finally {
    globalThis.fetch = orig
  }
})

test('cannot withdraw pending, reversed, canceled, or already-paid commissions', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts)
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c_hold', representative_id: 'rep_a', status: 'pending', amount_cents: 1500, release_at: '2099-01-01T00:00:00.000Z', payout_id: null },
      { id: 'c_rev', representative_id: 'rep_a', status: 'reversed', amount_cents: 1500, payout_id: null },
      { id: 'c_can', representative_id: 'rep_a', status: 'canceled', amount_cents: 1500, payout_id: null },
      { id: 'c_paid', representative_id: 'rep_a', status: 'paid', amount_cents: 1500, payout_id: 'pay_old' },
    ],
    payouts: [],
  })
  try {
    const result = await withdrawAffiliateAvailable({
      STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB,
    } as any, { userId: 'rep_a' })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 400)
    assert.equal(posts.filter((p) => p.includes('/v1/transfers')).length, 0)
    assert.equal(db.state.commissions.find((c) => c.id === 'c_hold')?.status, 'pending')
    assert.equal(db.state.commissions.find((c) => c.id === 'c_paid')?.status, 'paid')
  } finally {
    globalThis.fetch = orig
  }
})

test('affiliate A cannot withdraw affiliate B money', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts)
  const a = connectedRep('rep_a', 'acct_a')
  const b = connectedRep('rep_b', 'acct_b')
  const db = mockDb({
    rep: a,
    reps: [a, b],
    commissions: [
      { id: 'c_a', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
      { id: 'c_b1', representative_id: 'rep_b', status: 'available', amount_cents: 1500, payout_id: null },
      { id: 'c_b2', representative_id: 'rep_b', status: 'available', amount_cents: 1500, payout_id: null },
    ],
    payouts: [],
  })
  try {
    const result = await withdrawAffiliateAvailable({
      STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB,
    } as any, { userId: 'rep_a', clientBody: { representative_id: 'rep_b', stripe_account_id: 'acct_b' } })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.amount_cents, 1500)
    assert.equal(db.state.commissions.find((c) => c.id === 'c_a')?.status, 'paid')
    assert.equal(db.state.commissions.find((c) => c.id === 'c_b1')?.status, 'available')
    assert.equal(db.state.commissions.find((c) => c.id === 'c_b2')?.status, 'available')
  } finally {
    globalThis.fetch = orig
  }
})

test('concurrent withdrawals cannot send the same available balance twice', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts)
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
      { id: 'c2', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const [a, b] = await Promise.all([
      withdrawAffiliateAvailable(env, { userId: 'rep_a' }),
      withdrawAffiliateAvailable(env, { userId: 'rep_a' }),
    ])
    const transferred = [a, b].filter((r) => r.ok)
    assert.ok(transferred.length >= 1)
    assert.ok(transferred.every((r) => r.ok && r.amount_cents === 3000))
    assert.equal(db.state.payouts.filter((p) => p.status === 'paid').length, 1)
    assert.equal(db.state.commissions.every((c) => c.status === 'paid'), true)
    assert.equal(db.state.commissions.reduce((n, c) => n + Number(c.amount_cents), 0), 3000)
    assert.ok(posts.filter((p) => p.startsWith('POST') && p.includes('/v1/transfers')).length >= 1)
  } finally {
    globalThis.fetch = orig
  }
})

test('Stripe 4xx failure restores available money for a safe retry', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts, {
    transferStatus: 400,
    transferBody: { error: { message: 'Account cannot receive transfers' } },
  })
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
    ],
    payouts: [],
  })
  try {
    const result = await withdrawAffiliateAvailable({
      STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB,
    } as any, { userId: 'rep_a' })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.status, 503)
      assert.equal(result.error, AFFILIATE_WITHDRAW_USER_ERRORS.stripeFailed)
    }
    assert.equal(db.state.commissions[0].status, 'available')
    assert.equal(db.state.commissions[0].payout_id, null)
    assert.equal(db.state.payouts[0].status, 'failed')
  } finally {
    globalThis.fetch = orig
  }
})

test('network failure keeps the claim locked; retry completes the same payout once', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts, { throwOnTransfer: true })
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 4500, payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const first = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(first.ok, false)
    assert.equal(db.state.commissions[0].status, 'processing')
    assert.equal(db.state.payouts[0].status, 'processing')

    globalThis.fetch = stripeOnboardedFetch(posts)
    const retry = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(retry.ok, true)
    if (retry.ok) assert.equal(retry.amount_cents, 4500)
    assert.equal(db.state.commissions[0].status, 'paid')
    assert.equal(db.state.payouts.filter((p) => p.status === 'paid').length, 1)
    assert.ok(posts.filter((p) => p.startsWith('POST') && p.includes('/v1/transfers')).length >= 1)
  } finally {
    globalThis.fetch = orig
  }
})

test('pending Stripe transfer stays processing until the webhook confirms paid', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts, { transferBody: { id: 'tr_pending_1', status: 'pending' } })
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const result = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.payout_status, 'processing')
    assert.equal(db.state.commissions[0].status, 'processing')
    assert.equal(db.state.payouts[0].status, 'processing')
    assert.equal(db.state.payouts[0].stripe_transfer_id, 'tr_pending_1')
    assert.equal(db.ledger.some((e) => e.action === 'payout_submitted'), true)
    assert.equal(db.ledger.some((e) => e.action === 'payout_paid'), false)

    const handled = await syncAffiliatePayoutFromTransfer(env, {
      id: 'tr_pending_1',
      status: 'paid',
      metadata: {
        kind: 'affiliate_available_withdrawal',
        payout_id: db.state.payouts[0].id,
        representative_id: 'rep_a',
      },
    })
    assert.equal(handled.handled, true)
    assert.equal(db.state.commissions[0].status, 'paid')
    assert.equal(db.state.payouts[0].status, 'paid')
  } finally {
    globalThis.fetch = orig
  }
})

test('withdraw refuses a disconnected affiliate and does not Transfer', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts)
  const db = mockDb({
    rep: {
      user_id: 'rep_a',
      status: 'active',
      stripe_connect_account_id: null,
      stripe_connect_onboarded_at: null,
    },
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
    ],
    payouts: [],
  })
  try {
    const result = await withdrawAffiliateAvailable({
      STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB,
    } as any, { userId: 'rep_a' })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.status, 409)
      assert.equal(result.error, AFFILIATE_WITHDRAW_USER_ERRORS.notConnected)
    }
    assert.equal(db.state.commissions[0].status, 'available')
    assert.equal(posts.filter((p) => p.includes('/v1/transfers')).length, 0)
  } finally {
    globalThis.fetch = orig
  }
})

test('Phase 3 still does not send Connect job transfers or pending auto-payouts', async () => {
  const env = { DB: { prepare() { throw new Error('must not touch DB') } }, STRIPE_SECRET_KEY: 'sk_test_x' } as any
  assert.equal(await payoutPendingCommissions(env, 'rep_1'), 0)
  assert.equal(await transferToConnectAccount(env, { destinationAccountId: 'acct_1', amountCents: 300 }), null)
})

test('Stripe transfer failures: only definitive 4xx restore; 409/429/5xx stay locked', () => {
  assert.equal(classifyAffiliateTransferFailure(400, { error: { message: 'Account cannot receive transfers' } }), 'declined')
  assert.equal(classifyAffiliateTransferFailure(400, { error: { code: 'account_invalid' } }), 'declined')
  assert.equal(classifyAffiliateTransferFailure(404, { error: { message: 'No such destination' } }), 'declined')
  assert.equal(classifyAffiliateTransferFailure(409, { error: { message: 'Keys for idempotent requests can only be used with the same parameters' } }), 'unknown')
  assert.equal(classifyAffiliateTransferFailure(409, { error: { type: 'idempotency_error' } }), 'unknown')
  assert.equal(classifyAffiliateTransferFailure(400, { error: { type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters you originally provided' } }), 'unknown')
  assert.equal(classifyAffiliateTransferFailure(429, { error: { message: 'Too many requests' } }), 'unknown')
  assert.equal(classifyAffiliateTransferFailure(500, { error: { message: 'internal' } }), 'unknown')
  assert.equal(classifyAffiliateTransferFailure(503, null), 'unknown')
  assert.equal(classifyAffiliateTransferFailure(400, null), 'unknown')
})

test('Stripe 409 keeps the claim locked for the same payout and idempotency key', async () => {
  const posts: string[] = []
  const transfers: Array<{ amount: string; key: string; destination: string }> = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts, {
    transfers,
    transferStatus: 409,
    transferBody: { error: { type: 'idempotency_error', message: 'A request with that idempotency key is already in progress' } },
  })
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 4500, payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const first = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(first.ok, false)
    if (!first.ok) assert.equal(first.status, 503)
    assert.equal(db.state.commissions[0].status, 'processing')
    assert.equal(db.state.commissions[0].payout_id, db.state.payouts[0].id)
    assert.equal(db.state.payouts[0].status, 'processing')
    assert.equal(db.state.payouts[0].amount_cents, 4500)
    const payoutId = db.state.payouts[0].id
    assert.equal(transfers[0]?.key, `aff-withdraw-${payoutId}`)
    assert.equal(transfers[0]?.amount, '4500')

    globalThis.fetch = stripeOnboardedFetch(posts, { transfers, transferBody: { id: 'tr_after_409' } })
    const retry = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(retry.ok, true)
    if (retry.ok) assert.equal(retry.amount_cents, 4500)
    assert.equal(db.state.commissions[0].status, 'paid')
    assert.equal(db.state.payouts.filter((p) => p.status === 'paid').length, 1)
    assert.equal(db.state.payouts[0].id, payoutId)
    assert.equal(transfers[1]?.key, `aff-withdraw-${payoutId}`)
    assert.equal(transfers[1]?.amount, '4500')
    assert.equal(db.state.commissions.filter((c) => c.status === 'available').length, 0)
  } finally {
    globalThis.fetch = orig
  }
})

test('Stripe 429 and 5xx do not restore commissions', async () => {
  for (const transferStatus of [429, 500]) {
    const posts: string[] = []
    const orig = globalThis.fetch
    globalThis.fetch = stripeOnboardedFetch(posts, {
      transferStatus,
      transferBody: { error: { message: transferStatus === 429 ? 'rate limited' : 'stripe down' } },
    })
    const db = mockDb({
      rep: connectedRep(),
      commissions: [
        { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
      ],
      payouts: [],
    })
    try {
      const result = await withdrawAffiliateAvailable({
        STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB,
      } as any, { userId: 'rep_a' })
      assert.equal(result.ok, false, String(transferStatus))
      assert.equal(db.state.commissions[0].status, 'processing', String(transferStatus))
      assert.equal(db.state.payouts[0].status, 'processing', String(transferStatus))
      assert.equal(db.state.commissions[0].payout_id, db.state.payouts[0].id, String(transferStatus))
    } finally {
      globalThis.fetch = orig
    }
  }
})

test('overlapping withdraw 409 cannot unlock commissions for a second Transfer', async () => {
  const posts: string[] = []
  const transfers: Array<{ amount: string; key: string; destination: string }> = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts, {
    transfers,
    transferStatusForCall: (n) => (n === 1 ? 200 : 409),
    transferBodyForCall: (n) => (n === 1
      ? { id: 'tr_winner' }
      : { error: { type: 'idempotency_error', message: 'A request with that idempotency key is already in progress' } }),
  })
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 4500, payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const [a, b] = await Promise.all([
      withdrawAffiliateAvailable(env, { userId: 'rep_a' }),
      withdrawAffiliateAvailable(env, { userId: 'rep_a' }),
    ])
    const paid = [a, b].filter((r) => r.ok)
    assert.ok(paid.length >= 1)
    assert.ok(paid.every((r) => r.ok && r.amount_cents === 4500))
    assert.equal(db.state.commissions[0].status, 'paid')
    assert.equal(db.state.commissions[0].payout_id, db.state.payouts.find((p) => p.status === 'paid')?.id)
    assert.equal(db.state.commissions.filter((c) => c.status === 'available').length, 0)
    const keys = [...new Set(transfers.map((t) => t.key))]
    assert.equal(keys.length, 1)
    assert.ok(keys[0].startsWith('aff-withdraw-'))
    assert.ok(transfers.every((t) => t.amount === '4500'))
    assert.equal(db.state.payouts.filter((p) => p.status === 'paid').length, 1)
  } finally {
    globalThis.fetch = orig
  }
})

test('retry after timeout does not attach newly available $15 to the in-flight $45 payout', async () => {
  const posts: string[] = []
  const transfers: Array<{ amount: string; key: string; destination: string }> = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts, { transfers, throwOnTransfer: true })
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c9', representative_id: 'rep_a', status: 'available', amount_cents: 4500, payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const first = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(first.ok, false)
    assert.equal(db.state.commissions[0].status, 'processing')
    assert.equal(db.state.payouts[0].status, 'processing')
    assert.equal(db.state.payouts[0].amount_cents, 4500)
    const payoutId = db.state.payouts[0].id

    db.state.commissions.push({
      id: 'c3',
      representative_id: 'rep_a',
      status: 'available',
      amount_cents: 1500,
      payout_id: null,
    })

    globalThis.fetch = stripeOnboardedFetch(posts, { transfers, transferBody: { id: 'tr_frozen_9' } })
    const retry = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(retry.ok, true)
    if (retry.ok) {
      assert.equal(retry.amount_cents, 4500)
      assert.equal(retry.commission_count, 1)
    }
    assert.equal(db.state.payouts[0].id, payoutId)
    assert.equal(db.state.payouts[0].amount_cents, 4500)
    assert.equal(db.state.payouts.filter((p) => p.status === 'paid').length, 1)
    assert.equal(db.state.commissions.find((c) => c.id === 'c9')?.status, 'paid')
    assert.equal(db.state.commissions.find((c) => c.id === 'c3')?.status, 'available')
    assert.equal(db.state.commissions.find((c) => c.id === 'c3')?.payout_id, null)
    assert.ok(transfers.every((t) => t.amount === '4500'))
    assert.ok(transfers.every((t) => t.key === `aff-withdraw-${payoutId}`))
    assert.equal(transfers[transfers.length - 1]?.destination, 'acct_mine')

    const later = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(later.ok, true)
    if (later.ok) assert.equal(later.amount_cents, 1500)
    assert.equal(db.state.commissions.find((c) => c.id === 'c3')?.status, 'paid')
    assert.equal(db.state.payouts.length, 2)
    assert.notEqual(db.state.payouts[1].id, payoutId)
    assert.equal(transfers.filter((t) => t.amount === '1500').length, 1)
    assert.equal(transfers.filter((t) => t.key === `aff-withdraw-${db.state.payouts[1].id}`).length, 1)
  } finally {
    globalThis.fetch = orig
  }
})

test('duplicate transfer webhook does not pay the same payout twice', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = stripeOnboardedFetch(posts, { transferBody: { id: 'tr_pending_dup', status: 'pending' } })
  const db = mockDb({
    rep: connectedRep(),
    commissions: [
      { id: 'c1', representative_id: 'rep_a', status: 'available', amount_cents: 1500, payout_id: null },
    ],
    payouts: [],
  })
  const env = { STRIPE_SECRET_KEY: 'sk_test_x', WORKER_ENV: 'local', DB: db.DB } as any
  try {
    const result = await withdrawAffiliateAvailable(env, { userId: 'rep_a' })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.payout_status, 'processing')
    const event = {
      id: 'tr_pending_dup',
      status: 'paid',
      metadata: {
        kind: 'affiliate_available_withdrawal',
        payout_id: db.state.payouts[0].id,
        representative_id: 'rep_a',
      },
    }
    assert.equal((await syncAffiliatePayoutFromTransfer(env, event)).handled, true)
    assert.equal(db.state.payouts[0].status, 'paid')
    assert.equal(db.state.commissions[0].status, 'paid')
    const paidLedger = db.ledger.filter((e) => e.action === 'payout_paid').length
    assert.equal((await syncAffiliatePayoutFromTransfer(env, event)).handled, true)
    assert.equal(db.state.payouts[0].status, 'paid')
    assert.equal(db.state.commissions[0].status, 'paid')
    assert.equal(db.ledger.filter((e) => e.action === 'payout_paid').length, paidLedger)
    assert.equal(db.state.payouts.length, 1)
  } finally {
    globalThis.fetch = orig
  }
})
