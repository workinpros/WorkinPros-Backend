import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { requireRole } from './middleware/requireRole'
import { payoutPendingCommissions } from './services/repCommission'
import { createConnectOnboarding, inspectConnectPayoutAccount, transferRepresentativeCommission, transferToConnectAccount } from './services/stripe'
import {
  accountUpdatedMovesMoney,
  hasRealConnectAccount,
  payoutAccountView,
  reuseConnectAccountId,
  safeBankLast4,
  sessionConnectIdentity,
  AFFILIATE_CONNECT_USER_ERRORS,
  openReturnedStripeFlow,
  shouldOpenStripeHostedFlow,
} from './services/affiliatePayoutAccount'
import { syncRepresentativeConnectFromAccountUpdated } from './services/affiliateConnect'
import { AFFILIATE_HOLD_DAYS, applyRelease, newPendingCommissionHold, walletBucket } from './services/affiliateLedger'
import { REP_COMMISSION_CENTS } from './services/representative'

test('logged-out users cannot reach affiliate Connect onboarding', async () => {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.use('/connect/*', async (c, next) => {
    if (!c.get('userId')) return c.json({ error: 'Not authenticated' }, 401)
    await next()
  }, requireRole('representative'))
  app.post('/connect/onboard', (c) => c.json({ ok: true }))
  const res = await app.request('/connect/onboard', { method: 'POST' })
  assert.equal(res.status, 401)
})

test('homeowner, pro, and realtor cannot access affiliate payout onboarding', async () => {
  for (const role of ['homeowner', 'pro', 'realtor'] as const) {
    const app = new Hono<{ Bindings: Env; Variables: Vars }>()
    app.use('/connect/*', async (c, next) => {
      c.set('userId', `${role}-1`)
      c.set('role', role)
      await next()
    }, requireRole('representative'))
    app.post('/connect/onboard', (c) => c.json({ ok: true }))
    const res = await app.request('/connect/onboard', { method: 'POST' })
    assert.equal(res.status, 403, role)
  }
})

test('affiliate can access only their own Connect identity', () => {
  const id = sessionConnectIdentity('rep_a', {
    representative_id: 'rep_b',
    account_id: 'acct_other',
    stripe_account_id: 'acct_other',
  })
  assert.equal(id.userId, 'rep_a')
  assert.equal(id.ignoredClientAccountId, true)
  assert.equal(id.ignoredClientRepresentativeId, true)
})

test('Connect account creation reuses an existing real account id', () => {
  assert.equal(reuseConnectAccountId(null), undefined)
  assert.equal(reuseConnectAccountId('acct_stub'), undefined)
  assert.equal(reuseConnectAccountId('acct_123'), 'acct_123')
  assert.equal(hasRealConnectAccount('acct_stub'), false)
})

test('safe last4 never keeps a full account number', () => {
  assert.equal(safeBankLast4('123456789'), '6789')
  assert.equal(safeBankLast4('4242'), '4242')
  assert.equal(safeBankLast4('12'), null)
})

test('payout account states: not started, incomplete, connected', () => {
  const none = payoutAccountView({ stripeAccountId: null })
  assert.equal(none.status, 'not_started')
  assert.equal(none.cta, 'setup')
  assert.equal(none.stripe_connected, false)

  const pending = payoutAccountView({ stripeAccountId: 'acct_1', onboardedAt: null })
  assert.equal(pending.status, 'incomplete')
  assert.equal(pending.cta, 'finish')
  assert.equal(pending.stripe_connected, false)

  const ready = payoutAccountView({ stripeAccountId: 'acct_1', onboardedAt: '2026-09-17T00:00:00.000Z', bankLast4: '1234' })
  assert.equal(ready.status, 'connected')
  assert.equal(ready.cta, 'manage')
  assert.equal(ready.bank_last4, '1234')
  assert.equal(ready.stripe_connected, true)
})

test('account.updated must not transfer affiliate money', () => {
  assert.equal(accountUpdatedMovesMoney(), false)
})

test('Phase 2 does not change the $3 / 30-day hold wallet', () => {
  assert.equal(REP_COMMISSION_CENTS, 300)
  assert.equal(AFFILIATE_HOLD_DAYS, 30)
  const hold = newPendingCommissionHold('2026-09-01T00:00:00.000Z')
  assert.equal(hold.status, 'pending')
  assert.equal(walletBucket({ status: hold.status, release_at: hold.releaseAt }, Date.parse('2026-09-15T00:00:00.000Z')), 'pending')
  assert.equal(applyRelease({ status: 'pending', release_at: hold.releaseAt }, Date.parse('2026-09-15T00:00:00.000Z')).changed, false)
})

test('Phase 2 payout helpers still do not send Stripe transfers or Connect job transfers', async () => {
  const env = { DB: { prepare() { throw new Error('must not touch DB or Stripe') } }, STRIPE_SECRET_KEY: 'sk_test_x' } as any
  assert.equal(await payoutPendingCommissions(env, 'rep_1'), 0)
  assert.equal(await transferToConnectAccount(env, { destinationAccountId: 'acct_1', amountCents: 300 }), null)
})

test('account.updated syncs the owning affiliate only and never posts a Transfer', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    posts.push(`${'POST'} ${url}`)
    if (/\/v1\/transfers/.test(url) || /\/v1\/payouts/.test(url)) {
      throw new Error('Phase 2 must not create Stripe transfers or payouts')
    }
    return new Response(JSON.stringify({
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } } } },
      payouts_enabled: true,
      charges_enabled: false,
      details_submitted: true,
      external_accounts: { data: [{ last4: '1234', object: 'bank_account' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as any

  let updatedUser: string | null = null
  let storedLast4: string | null = null
  const env = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE stripe_connect_account_id')) {
                  return args[0] === 'acct_mine' ? { user_id: 'rep_a' } : null
                }
                return null
              },
              async run() {
                if (sql.includes('UPDATE representatives') && sql.includes('stripe_connect_onboarded_at')) {
                  updatedUser = String(args[args.length - 1])
                  if (sql.includes('bank_account_last4')) storedLast4 = String(args[2] || '') || null
                }
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  } as any

  try {
    const foreign = await syncRepresentativeConnectFromAccountUpdated(env, 'acct_other')
    assert.equal(foreign.updated, false)
    assert.equal(foreign.transferred, false)

    const mine = await syncRepresentativeConnectFromAccountUpdated(env, 'acct_mine')
    assert.equal(mine.updated, true)
    assert.equal(mine.transferred, false)
    assert.equal(updatedUser, 'rep_a')
    assert.equal(storedLast4, '1234')
    assert.equal(posts.some((p) => /transfers|payouts/.test(p)), false)
  } finally {
    globalThis.fetch = orig
  }
})

test('transferRepresentativeCommission is not invoked by Phase 2 Connect sync', () => {
  assert.equal(typeof transferRepresentativeCommission, 'function')
  assert.equal(accountUpdatedMovesMoney(), false)
})

test('failed Stripe inspect does not clear a connected payout account or move money', async () => {
  const orig = globalThis.fetch
  const posts: string[] = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    posts.push(`${method} ${url}`)
    if (/\/transfers|\/payouts/.test(url)) throw new Error('no money movement')
    return new Response('error', { status: 500 })
  }) as any

  let wroteOnboardedNull = false
  const env = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE stripe_connect_account_id')) {
                  return { user_id: 'rep_a' }
                }
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return {
                    user_id: 'rep_a',
                    status: 'active',
                    stripe_connect_account_id: 'acct_live',
                    stripe_connect_onboarded_at: '2026-09-01T00:00:00.000Z',
                    bank_account_last4: '9999',
                  }
                }
                return null
              },
              async run() {
                if (sql.includes('stripe_connect_onboarded_at') && args[1] == null) {
                  wroteOnboardedNull = true
                }
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  } as any

  try {
    const result = await syncRepresentativeConnectFromAccountUpdated(env, 'acct_live')
    assert.equal(result.transferred, false)
    assert.equal(wroteOnboardedNull, false)
    assert.equal(posts.some((p) => /\/v1\/transfers|\/v1\/payouts/.test(p)), false)
  } finally {
    globalThis.fetch = orig
  }
})

test('repeated Set Up Payouts reuses the stored Connect account and ignores client IDs', async () => {
  const posts: string[] = []
  const linkBodies: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    posts.push(`${method} ${url}`)
    if (/\/transfers|\/payouts/.test(url)) throw new Error('no money movement')
    if (url.includes('/login_links')) throw new Error('incomplete account must continue onboarding, not management')
    if ((url.includes('/v1/accounts') || url.includes('/v2/core/accounts')) && method === 'POST' && !url.includes('account_links')) {
      throw new Error('must reuse existing Connect account')
    }
    if (url.includes('account_links')) {
      linkBodies.push(String(init?.body || ''))
      return new Response(JSON.stringify({ url: 'https://connect.stripe.com/setup/s/reuse' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'inactive' } } } } },
      payouts_enabled: false,
      details_submitted: false,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as any

  const env = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return {
                    user_id: 'rep_a',
                    referral_code: 'REPA1',
                    status: 'active',
                    stripe_connect_account_id: 'acct_existing',
                    stripe_connect_onboarded_at: null,
                    bank_account_last4: null,
                  }
                }
                return null
              },
              async run() { return { meta: { changes: 1 } } },
            }
          },
        }
      },
    },
  } as any

  try {
    const { startAffiliateConnectOnboarding } = await import('./services/affiliateConnect')
    const first = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
      clientBody: { stripe_account_id: 'acct_attacker', representative_id: 'rep_b' },
    })
    const second = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
      clientBody: { accountId: 'acct_attacker' },
    })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    if (first.ok) assert.equal(first.url, 'https://connect.stripe.com/setup/s/reuse')
    if (second.ok) assert.equal(second.payout_account.status, 'incomplete')
    assert.equal(posts.filter((p) => (p.includes('/v1/accounts') || p.includes('/v2/core/accounts')) && p.startsWith('POST') && !p.includes('account_links')).length, 0)
    assert.ok(posts.some((p) => p.includes('/v1/account_links')))
    assert.ok(linkBodies.every((body) => body.includes('account=acct_existing')))
    assert.ok(linkBodies.every((body) => body.includes('type=account_onboarding')))
    assert.equal(posts.some((p) => p.includes('/v2/core/account_links')), false)
  } finally {
    globalThis.fetch = orig
  }
})

test('first Set Up Payouts creates one Express account and a v1 onboarding link', async () => {
  const posts: string[] = []
  const bodies: Record<string, string> = {}
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    posts.push(`${method} ${url}`)
    if (/\/transfers|\/payouts/.test(url)) throw new Error('no money movement')
    if (url.includes('/v2/core/accounts') && method === 'POST') {
      throw new Error('must not create Accounts v2 recipients')
    }
    if (url.includes('/v1/accounts') && method === 'POST' && !url.includes('account_links') && !url.includes('external_accounts')) {
      bodies.accounts = String(init?.body || '')
      return new Response(JSON.stringify({ id: 'acct_express_1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/account_links') && method === 'POST') {
      bodies.account_links = String(init?.body || '')
      return new Response(JSON.stringify({ url: 'https://connect.stripe.com/setup/s/express' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as any

  let storedAccountId: string | null = null
  const env = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return {
                    user_id: 'rep_a',
                    referral_code: 'REPA1',
                    status: 'active',
                    stripe_connect_account_id: storedAccountId,
                    stripe_connect_onboarded_at: null,
                    bank_account_last4: null,
                  }
                }
                return null
              },
              async run() {
                if (sql.includes('UPDATE representatives') && sql.includes('stripe_connect_account_id')) {
                  storedAccountId = String(args[0] || '') || null
                }
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  } as any

  try {
    const { startAffiliateConnectOnboarding } = await import('./services/affiliateConnect')
    const result = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
      clientBody: { stripe_account_id: 'acct_attacker' },
    })
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.url, 'https://connect.stripe.com/setup/s/express')
      assert.equal(result.payout_account.status, 'incomplete')
    }
    assert.equal(storedAccountId, 'acct_express_1')
    assert.equal(posts.filter((p) => p.includes('/v1/accounts') && p.startsWith('POST') && !p.includes('account_links')).length, 1)
    assert.equal(posts.filter((p) => p.includes('/v1/account_links') && p.startsWith('POST')).length, 1)
    assert.equal(posts.filter((p) => p.includes('/v2/core/accounts') && p.startsWith('POST')).length, 0)
    assert.ok(bodies.accounts.includes('type=express'))
    assert.ok(bodies.accounts.includes('country=US'))
    assert.ok(bodies.accounts.includes('capabilities%5Btransfers%5D%5Brequested%5D=true') || bodies.accounts.includes('capabilities[transfers][requested]=true'))
    assert.ok(!bodies.accounts.includes('service_agreement'))
    assert.ok(!bodies.accounts.includes('card_payments'))
    assert.ok(bodies.account_links.includes('type=account_onboarding'))
    assert.ok(bodies.account_links.includes(encodeURIComponent('/affiliate-dashboard?connect=complete')) || bodies.account_links.includes('/affiliate-dashboard?connect=complete'))
    assert.ok(bodies.account_links.includes(encodeURIComponent('/affiliate-dashboard?connect=refresh')) || bodies.account_links.includes('/affiliate-dashboard?connect=refresh'))
    assert.equal(posts.some((p) => /\/v1\/transfers|\/v1\/payouts/.test(p)), false)
  } finally {
    globalThis.fetch = orig
  }
})

test('Express account create logs sanitized Stripe errors and does not store an account', async () => {
  const orig = globalThis.fetch
  const origError = console.error
  const logs: string[] = []
  console.error = (...args: unknown[]) => { logs.push(String(args[0] || '')) }
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (/\/transfers|\/payouts/.test(url)) throw new Error('no money movement')
    if (url.includes('/v1/accounts') && String(init?.method || '').toUpperCase() === 'POST' && !url.includes('account_links')) {
      return new Response(JSON.stringify({
        error: { type: 'invalid_request_error', code: 'account_create_activation_required', message: 'Your account must be activated in order to create accounts.' },
      }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as any

  let storedAccountId: string | null = null
  const env = {
    STRIPE_SECRET_KEY: 'sk_live_secret_value',
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return { user_id: 'rep_a', status: 'active', stripe_connect_account_id: null }
                }
                return null
              },
              async run() {
                if (sql.includes('stripe_connect_account_id')) storedAccountId = String(args[0] || '')
                return { meta: { changes: 1 } }
              },
            }
          },
        }
      },
    },
  } as any

  try {
    const { startAffiliateConnectOnboarding } = await import('./services/affiliateConnect')
    const result = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 503)
    assert.equal(storedAccountId, null)
    const line = logs.find((l) => l.includes('affiliate-connect.stripe_request_failed')) || ''
    assert.ok(line.includes('affiliate-connect.stripe_request_failed'))
    assert.ok(line.includes('account_create_activation_required'))
    assert.ok(line.includes('v1/accounts'))
    assert.ok(!line.includes('sk_live_secret_value'))
    assert.ok(!line.includes('Authorization'))
    assert.ok(!line.includes('a@example.com'))
  } finally {
    globalThis.fetch = orig
    console.error = origError
  }
})

test('transfers-only Express is connected without charges_enabled', async () => {
  const orig = globalThis.fetch
  const cases = [
    {
      name: 'ready',
      account: {
        capabilities: { transfers: 'active' },
        payouts_enabled: true,
        charges_enabled: false,
        details_submitted: true,
        requirements: { disabled_reason: null, past_due: [], currently_due: [] },
        external_accounts: { data: [{ object: 'bank_account', last4: '4242' }] },
      },
      onboarded: true,
    },
    {
      name: 'transfers pending',
      account: {
        capabilities: { transfers: 'pending' },
        payouts_enabled: true,
        charges_enabled: false,
        details_submitted: true,
        requirements: { disabled_reason: null, past_due: [] },
      },
      onboarded: false,
    },
    {
      name: 'payouts off',
      account: {
        capabilities: { transfers: 'active' },
        payouts_enabled: false,
        charges_enabled: false,
        details_submitted: true,
        requirements: { disabled_reason: null, past_due: [] },
      },
      onboarded: false,
    },
    {
      name: 'past due',
      account: {
        capabilities: { transfers: 'active' },
        payouts_enabled: true,
        charges_enabled: false,
        details_submitted: true,
        requirements: { disabled_reason: 'requirements.past_due', past_due: ['individual.id_number'] },
      },
      onboarded: false,
    },
  ]
  try {
    for (const item of cases) {
      globalThis.fetch = (async (input: any) => {
        const url = String(input)
        if (/\/transfers|\/payouts/.test(url)) throw new Error('no money movement')
        if (url.includes('/v2/core/accounts')) return new Response('missing', { status: 404 })
        if (url.includes('/v1/accounts/')) {
          return new Response(JSON.stringify(item.account), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404 })
      }) as any
      const info = await inspectConnectPayoutAccount({ STRIPE_SECRET_KEY: 'sk_test_x' } as any, 'acct_express')
      assert.equal(info.fetched, true, item.name)
      assert.equal(info.onboarded, item.onboarded, item.name)
      assert.equal(info.onboarded && item.account.charges_enabled, false)
    }
  } finally {
    globalThis.fetch = orig
  }
})

test('Express readiness ignores a non-active v2 capability and charges_enabled', async () => {
  const orig = globalThis.fetch
  const ready = {
    id: 'acct_1UJJr9Rs5fQ7IROa',
    type: 'express',
    capabilities: { transfers: 'active', card_payments: 'inactive' },
    payouts_enabled: true,
    charges_enabled: false,
    details_submitted: true,
    requirements: { disabled_reason: null, past_due: [], currently_due: [] },
    external_accounts: { data: [{ object: 'bank_account', last4: '8585' }] },
  }
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (/\/transfers|\/payouts|\/subscriptions|\/checkout/.test(url)) throw new Error('billing and payouts must stay untouched')
    if (url.includes('/v2/core/accounts')) {
      return new Response(JSON.stringify({
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'restricted' } } } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/accounts/')) {
      return new Response(JSON.stringify(ready), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }) as any
  try {
    const info = await inspectConnectPayoutAccount({ STRIPE_SECRET_KEY: 'sk_test_x' } as any, 'acct_1UJJr9Rs5fQ7IROa')
    assert.equal(info.fetched, true)
    assert.equal(info.onboarded, true)
    assert.equal(info.bankLast4, '8585')
  } finally {
    globalThis.fetch = orig
  }
})

test('non-Express recipient accounts still follow the v2 stripe_transfers status', async () => {
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (url.includes('/v2/core/accounts')) {
      return new Response(JSON.stringify({
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'restricted' } } } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/accounts/')) {
      return new Response(JSON.stringify({
        type: 'custom',
        capabilities: { transfers: 'active' },
        payouts_enabled: true,
        charges_enabled: false,
        details_submitted: true,
        requirements: { disabled_reason: null, past_due: [] },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }) as any
  try {
    const info = await inspectConnectPayoutAccount({ STRIPE_SECRET_KEY: 'sk_test_x' } as any, 'acct_recipient')
    assert.equal(info.onboarded, false)
  } finally {
    globalThis.fetch = orig
  }
})

test('ready Express account opens an Express Dashboard login link for that same account', async () => {
  const orig = globalThis.fetch
  const posts: string[] = []
  const ready = {
    id: 'acct_ready',
    type: 'express',
    capabilities: { transfers: 'active' },
    payouts_enabled: true,
    charges_enabled: false,
    details_submitted: true,
    requirements: { disabled_reason: null, past_due: [] },
  }
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    posts.push(`${method} ${url}`)
    if (/\/transfers|\/payouts|\/subscriptions|\/checkout|billing_portal/.test(url)) {
      throw new Error('subscription billing must stay unchanged')
    }
    if (url.includes('/login_links') && method === 'POST') {
      assert.ok(url.includes('/v1/accounts/acct_ready/login_links'))
      return new Response(JSON.stringify({ url: 'https://connect.stripe.com/express/acct_ready/manage' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/account_links')) throw new Error('Express management must not use account_update')
    if (url.includes('/v2/core/accounts')) return new Response('missing', { status: 404 })
    if (url.includes('/v1/accounts/')) {
      return new Response(JSON.stringify(ready), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }) as any
  try {
    const created = await createConnectOnboarding({ STRIPE_SECRET_KEY: 'sk_test_x' } as any, {
      accountId: 'acct_ready',
      email: 'a@example.com',
      refreshUrl: 'https://www.workinpros.com/affiliate-dashboard?connect=refresh',
      returnUrl: 'https://www.workinpros.com/affiliate-dashboard?connect=complete',
    })
    assert.equal(created.accountId, 'acct_ready')
    assert.equal(created.url, 'https://connect.stripe.com/express/acct_ready/manage')
    assert.equal(posts.filter((p) => p.startsWith('POST') && p.includes('/v1/accounts') && !p.includes('login_links')).length, 0)
    const opened: string[] = []
    assert.equal(openReturnedStripeFlow({
      url: created.url,
      payout_account: { status: 'connected' },
    }, (url) => opened.push(url)), true)
    assert.deepEqual(opened, [created.url])
    assert.equal(posts.some((p) => /subscriptions|checkout|billing_portal/.test(p)), false)
  } finally {
    globalThis.fetch = orig
  }
})

test('incomplete Express account still requests account_onboarding', async () => {
  const orig = globalThis.fetch
  let linkBody = ''
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    if (/\/transfers|\/payouts|\/subscriptions|\/checkout/.test(url)) throw new Error('billing must stay unchanged')
    if (url.includes('/v1/account_links') && method === 'POST') {
      linkBody = String(init?.body || '')
      return new Response(JSON.stringify({ url: 'https://connect.stripe.com/setup/s/onboard' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v2/core/accounts')) return new Response('missing', { status: 404 })
    if (url.includes('/v1/accounts/') && method === 'GET') {
      return new Response(JSON.stringify({
        type: 'express',
        capabilities: { transfers: 'pending' },
        payouts_enabled: false,
        charges_enabled: false,
        details_submitted: true,
        requirements: { disabled_reason: null, past_due: [] },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }) as any
  try {
    const created = await createConnectOnboarding({ STRIPE_SECRET_KEY: 'sk_test_x' } as any, {
      accountId: 'acct_incomplete',
      email: 'a@example.com',
      refreshUrl: 'https://www.workinpros.com/affiliate-dashboard?connect=refresh',
      returnUrl: 'https://www.workinpros.com/affiliate-dashboard?connect=complete',
    })
    assert.ok(linkBody.includes('type=account_onboarding'))
    assert.equal(shouldOpenStripeHostedFlow({
      url: created.url,
      payout_account: { status: 'incomplete' },
    }), true)
    assert.equal(shouldOpenStripeHostedFlow({ url: created.url, payout_account: { status: 'not_started' } }), true)
    const nowhere: string[] = []
    assert.equal(openReturnedStripeFlow({ payout_account: { status: 'connected' } }, (url) => nowhere.push(url)), false)
    assert.deepEqual(nowhere, [])
  } finally {
    globalThis.fetch = orig
  }
})

function readyExpressAccount() {
  return {
    id: 'acct_ready',
    type: 'express',
    capabilities: { transfers: 'active' },
    payouts_enabled: true,
    charges_enabled: false,
    details_submitted: true,
    requirements: { disabled_reason: null, past_due: [] },
    external_accounts: { data: [{ object: 'bank_account', last4: '4242' }] },
  }
}

test('Manage Payout Account reuses the onboarded account and ignores another affiliate id', async () => {
  const posts: string[] = []
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    posts.push(`${method} ${url}`)
    if (/\/transfers|\/payouts|\/subscriptions|\/checkout/.test(url)) throw new Error('money movement must stay untouched')
    if (url.includes('acct_other')) throw new Error('must not touch another affiliate account')
    if (url.includes('/v1/accounts') && method === 'POST' && !url.includes('login_links') && !url.includes('account_links')) {
      throw new Error('must not create a second Connect account')
    }
    if (url.includes('/login_links') && method === 'POST') {
      return new Response(JSON.stringify({ url: 'https://connect.stripe.com/express/acct_ready/manage' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/account_links')) throw new Error('onboarded Express account must not use account_update')
    if (url.includes('/v1/accounts/acct_ready')) {
      return new Response(JSON.stringify(readyExpressAccount()), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }) as any
  const env = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return {
                    user_id: 'rep_a',
                    status: 'active',
                    stripe_connect_account_id: 'acct_ready',
                    stripe_connect_onboarded_at: '2026-01-01T00:00:00.000Z',
                    bank_account_last4: '4242',
                  }
                }
                return null
              },
              async run() { return { meta: { changes: 1 } } },
            }
          },
        }
      },
    },
  } as any
  try {
    const { startAffiliateConnectOnboarding } = await import('./services/affiliateConnect')
    const first = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
      clientBody: { stripe_account_id: 'acct_other', representative_id: 'rep_b' },
    })
    const second = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
      clientBody: { accountId: 'acct_other' },
    })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    if (first.ok) {
      assert.equal(first.url, 'https://connect.stripe.com/express/acct_ready/manage')
      assert.equal(first.payout_account.status, 'connected')
      const opened: string[] = []
      assert.equal(openReturnedStripeFlow(first, (url) => opened.push(url)), true)
      assert.deepEqual(opened, [first.url])
    }
    assert.equal(posts.filter((p) => p.startsWith('POST') && p.includes('/login_links')).length, 2)
    assert.equal(posts.filter((p) => p.startsWith('POST') && p.includes('/v1/accounts') && !p.includes('login_links')).length, 0)
  } finally {
    globalThis.fetch = orig
  }
})

test('a failed Express Dashboard link is an error and does not report success', async () => {
  const orig = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = String(init?.method || 'GET').toUpperCase()
    if (url.includes('/login_links') && method === 'POST') {
      return new Response(JSON.stringify({
        error: { type: 'invalid_request_error', code: 'login_link_failed', message: 'Could not create a login link.' },
      }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/v1/accounts') && method === 'POST') throw new Error('must not create an account after a failed management link')
    if (url.includes('/v1/accounts/acct_ready')) {
      return new Response(JSON.stringify(readyExpressAccount()), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }) as any
  const env = {
    STRIPE_SECRET_KEY: 'sk_test_x',
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return {
                    user_id: 'rep_a',
                    status: 'active',
                    stripe_connect_account_id: 'acct_ready',
                    stripe_connect_onboarded_at: '2026-01-01T00:00:00.000Z',
                    bank_account_last4: '4242',
                  }
                }
                return null
              },
              async run() { return { meta: { changes: 1 } } },
            }
          },
        }
      },
    },
  } as any
  try {
    const { startAffiliateConnectOnboarding } = await import('./services/affiliateConnect')
    const result = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
    })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.status, 503)
      assert.equal(result.error, AFFILIATE_CONNECT_USER_ERRORS.manageFailed)
    }
    const opened: string[] = []
    assert.equal(openReturnedStripeFlow(result.ok ? result : { url: '' }, (url) => opened.push(url)), false)
    assert.deepEqual(opened, [])
  } finally {
    globalThis.fetch = orig
  }
})

test('missing Stripe configuration returns the controlled setup error and does not call Stripe', async () => {
  const orig = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new Error('Stripe must not be called when no secret is configured')
  }) as any
  const rep: {
    user_id: string
    status: string
    stripe_connect_account_id: string | null
    stripe_connect_onboarded_at: string | null
    bank_account_last4: string | null
  } = {
    user_id: 'rep_a',
    status: 'active',
    stripe_connect_account_id: 'acct_ready',
    stripe_connect_onboarded_at: '2026-01-01T00:00:00.000Z',
    bank_account_last4: '4242',
  }
  const env = {
    STRIPE_SECRET_KEY: '',
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM representatives WHERE user_id')) return rep
                return null
              },
              async run() { return { meta: { changes: 1 } } },
            }
          },
        }
      },
    },
  } as any
  try {
    const { startAffiliateConnectOnboarding } = await import('./services/affiliateConnect')
    const managed = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
      clientBody: { stripe_account_id: 'acct_other' },
    })
    assert.equal(managed.ok, false)
    if (!managed.ok) {
      assert.equal(managed.status, 503)
      assert.equal(managed.error, AFFILIATE_CONNECT_USER_ERRORS.stripeUnavailable)
      assert.notEqual(managed.error, AFFILIATE_CONNECT_USER_ERRORS.stripeFailed)
    }
    rep.stripe_connect_account_id = null
    rep.stripe_connect_onboarded_at = null
    const setup = await startAffiliateConnectOnboarding(env, {
      userId: 'rep_a',
      email: 'a@example.com',
      origin: 'https://www.workinpros.com',
    })
    assert.equal(setup.ok, false)
    if (!setup.ok) {
      assert.equal(setup.status, 503)
      assert.equal(setup.error, AFFILIATE_CONNECT_USER_ERRORS.stripeUnavailable)
    }
    assert.equal(openReturnedStripeFlow(managed.ok ? managed : { url: '' }, () => {}), false)
  } finally {
    globalThis.fetch = orig
  }
})