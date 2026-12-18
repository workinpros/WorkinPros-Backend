import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { representativeRouter } from './routes/representative'
import { reverseCommissionForInvoice } from './services/repCommission'
import {
  AFFILIATE_HOLD_DAYS,
  completedPayoutIsLeftIntact,
  ledgerKeyRefundAfterPayout,
  walletBalances,
} from './services/affiliateLedger'
import {
  DEFAULT_AFFILIATE_COMMISSION_CENTS,
  publicAffiliateProgram,
} from './services/affiliateCommissionSetting'
import {
  REP_COOKIE_MAX_AGE,
  chargeRefundReversesCommission,
  isAffiliateSelfReferral,
  shouldCreateCommission,
} from './services/representative'
import { serverWithdrawalCents, sessionConnectIdentity } from './services/affiliatePayoutAccount'
import { PLANS } from './services/stripe'

const root = path.dirname(fileURLToPath(import.meta.url))

function read(rel: string) {
  return readFileSync(path.join(root, rel), 'utf8')
}

test('catalog defaults stay monthly Pro and yearly Realtor', () => {
  assert.equal(PLANS.pro_monthly.price_cents, 999)
  assert.equal(PLANS.pro_monthly.interval, 'month')
  assert.equal(PLANS.realtor_monthly.price_cents, 2499)
  assert.equal(PLANS.realtor_monthly.interval, 'year')
  const stripe = read('services/stripe.ts')
  assert.match(stripe, /getAppConfig\(db, planPriceKey\(plan\)\)/)
})

test('commission uses the admin amount and ignores a $0 trial invoice', () => {
  const changed = shouldCreateCommission({
    referredRole: 'pro', plan: 'pro_monthly', invoicePaidCents: 999, invoiceId: 'in_new',
    alreadyCommissioned: false, representativeId: 'rep_1', representativeActive: true, complimentary: false,
    commissionCents: 450,
  })
  assert.equal(changed.ok, true)
  if (changed.ok) assert.equal(changed.amountCents, 450)
  const historical = { amount_cents: DEFAULT_AFFILIATE_COMMISSION_CENTS }
  assert.equal(historical.amount_cents, 300)
  assert.equal(shouldCreateCommission({
    referredRole: 'pro', plan: 'pro_monthly', invoicePaidCents: 0, invoiceId: 'in_trial',
    alreadyCommissioned: false, representativeId: 'rep_1', representativeActive: true, complimentary: false,
    commissionCents: 450,
  }).ok, false)
})

test('realtor and homeowner payments do not create an affiliate-wallet commission', () => {
  for (const input of [
    { referredRole: 'realtor' as const, plan: 'realtor_monthly' },
    { referredRole: 'homeowner' as const, plan: 'pro_monthly' },
    { referredRole: 'pro' as const, plan: 'realtor_monthly' },
  ]) {
    const decision = shouldCreateCommission({
      referredRole: input.referredRole, plan: input.plan, invoicePaidCents: 2499, invoiceId: 'in_x',
      alreadyCommissioned: false, representativeId: 'rep_1', representativeActive: true, complimentary: false,
      commissionCents: 300,
    })
    assert.equal(decision.ok, false)
  }
})

test('first-touch attribution and self-referral stay in place', () => {
  const queries = read('db/queries.ts')
  assert.match(queries, /referred_by_representative_id IS NULL/)
  assert.equal(isAffiliateSelfReferral(
    { id: 'u1', email: 'Same@Example.com' },
    { user_id: 'rep', email: 'same@example.com' },
  ), true)
  assert.equal(isAffiliateSelfReferral(
    { id: 'u1', email: 'owner@example.com' },
    { user_id: 'rep', email: 'rep@example.com' },
  ), false)
  assert.equal(REP_COOKIE_MAX_AGE, 60 * 60 * 24 * 30)
  assert.equal(AFFILIATE_HOLD_DAYS, 30)
})

test('partial refunds do not reverse commission; full refunds do', () => {
  assert.equal(chargeRefundReversesCommission({ refunded: false, amount: 999, amount_refunded: 100 }), false)
  assert.equal(chargeRefundReversesCommission({ refunded: false, amount: 999, amount_refunded: 999 }), true)
})

test('any positive available balance can be withdrawn and the client cannot set the amount', () => {
  assert.equal(serverWithdrawalCents(1, { amount_cents: 99999 }), 1)
  assert.equal(serverWithdrawalCents(0, { amount_cents: 500 }), 0)
  const id = sessionConnectIdentity('rep_session', {
    amount_cents: 1,
    stripe_account_id: 'acct_forged',
    representative_id: 'rep_other',
  })
  assert.equal(id.userId, 'rep_session')
  assert.equal(id.ignoredClientAccountId, true)
  assert.equal(id.ignoredClientRepresentativeId, true)
})

test('a refund after a completed payout leaves the commission paid', async () => {
  let ledger = 0
  let statusWrites = 0
  const keys = new Set<string>()
  const paid = {
    id: 'c_paid', status: 'paid', representative_id: 'r1', amount_cents: 300,
    stripe_invoice_id: 'in_paid', stripe_payment_intent_id: null,
    stripe_transfer_id: 'tr_done', payout_id: 'po_1',
  }
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                return sql.includes('representative_commissions') ? { ...paid } : null
              },
              async run() {
                if (sql.includes("status = 'reversed'")) {
                  statusWrites += 1
                  return { meta: { changes: 1 } }
                }
                if (sql.includes('INSERT INTO representative_ledger_events')) {
                  const key = String(args[args.length - 1] ?? '')
                  if (keys.has(key)) {
                    throw new Error('UNIQUE constraint failed: representative_ledger_events.idempotency_key')
                  }
                  keys.add(key)
                  ledger += 1
                  return { meta: { changes: 1 } }
                }
                throw new Error(`unexpected sql: ${sql}`)
              },
            }
          },
        }
      },
    },
  } as any
  const first = await reverseCommissionForInvoice(env, 'in_paid')
  const second = await reverseCommissionForInvoice(env, 'in_paid')
  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal(ledger, 1)
  assert.equal(statusWrites, 0)
  assert.equal(completedPayoutIsLeftIntact('paid'), true)
  assert.equal([...keys][0], ledgerKeyRefundAfterPayout('c_paid'))
  const balances = walletBalances([{ status: 'paid', amount_cents: 300, release_at: '2026-01-01T00:00:00.000Z' }], Date.parse('2026-08-01T00:00:00.000Z'))
  assert.equal(balances.paid_cents, 300)
  assert.equal(balances.available_cents, 0)
  assert.equal(balances.reversed_cents, 0)
  const handler = read('services/repCommission.ts')
  assert.equal(handler.includes('reverseRepresentativeTransfer'), false)
})

test('subscription gates stay on paid tools and off lapsed booking and message history', () => {
  assert.match(read('routes/leads.ts'), /requireActiveSubscription/)
  assert.match(read('routes/leads.ts'), /listRealtorIdsPreferringPro/)
  assert.equal(read('routes/leads.ts').includes('listPreferredProIdsForRealtor'), false)
  assert.match(read('routes/quotes.ts'), /requireActiveSubscription/)
  assert.match(read('routes/clients.ts'), /requireActiveSubscription/)
  assert.match(read('routes/transactions.ts'), /requireActiveSubscription/)
  const messages = read('routes/messages.ts')
  assert.match(messages, /messagesRouter\.post\('\/conversations', requireActiveSubscription\)/)
  assert.match(messages, /messagesRouter\.get\('\/conversations', requireProSignupPayment/)
  assert.equal(messages.includes("messagesRouter.get('/conversations', requireActiveSubscription"), false)
  const bookings = read('routes/bookings.ts')
  assert.match(bookings, /requireProSignupPayment/)
  assert.equal(bookings.includes('requireActiveSubscription'), false)
})

function programDb(value: string | null) {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            async first() {
              if (!sql.includes('app_config')) return null
              return value == null ? null : { value }
            },
          }
        },
      }
    },
  }
}

test('public program endpoint returns the configured commission without secrets', async () => {
  const res = await representativeRouter.request('/program', { method: 'GET' }, {
    DB: programDb('450'),
  } as any)
  assert.equal(res.status, 200)
  const body = await res.json() as Record<string, unknown>
  assert.deepEqual(body, publicAffiliateProgram(450))
  assert.equal('configured' in body, false)
  assert.equal(JSON.stringify(body).includes('sk_'), false)
})

test('public program endpoint uses the default when unset and fails closed when invalid', async () => {
  const missing = await representativeRouter.request('/program', { method: 'GET' }, {
    DB: programDb(null),
  } as any)
  assert.equal(missing.status, 200)
  const body = await missing.json() as { commission_cents: number }
  assert.equal(body.commission_cents, DEFAULT_AFFILIATE_COMMISSION_CENTS)
  const invalid = await representativeRouter.request('/program', { method: 'GET' }, {
    DB: programDb('nope'),
  } as any)
  assert.equal(invalid.status, 503)
})
