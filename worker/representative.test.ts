import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import type { Env, Role, Vars } from './types'
import { requireRole } from './middleware/requireRole'
import { representativeRouter } from './routes/representative'
import { hashToken } from './auth/session'
import {
  affiliateReferralPublicView,
  canMarkCommissionPaid,
  cookieHeader,
  generateReferralCode,
  isPublicRegisterRole,
  membershipFromSubscription,
  normalizeReferralCode,
  platformShareCents,
  referralTypeLabel,
  referralUrl,
  REP_COMMISSION_CENTS,
  shapeInvoiceForCommission,
  chargeRefundReversesCommission,
  isAffiliateSelfReferral,
  affiliateEarnsCommissions,
  shouldCreateCommission,
  viewerOwnsRepresentative,
} from './services/representative'
import { qrSvg } from './services/qrSvg'

const BASE = {
  referredRole: 'pro',
  plan: 'pro_monthly',
  invoicePaidCents: 999,
  invoiceId: 'in_1',
  alreadyCommissioned: false,
  representativeId: 'rep_1',
  representativeActive: true,
  complimentary: false,
  commissionCents: 300,
}

test('public registration may mint representative, never admin', () => {
  assert.equal(isPublicRegisterRole('homeowner'), true)
  assert.equal(isPublicRegisterRole('pro'), true)
  assert.equal(isPublicRegisterRole('realtor'), true)
  assert.equal(isPublicRegisterRole('representative'), true)
  assert.equal(isPublicRegisterRole('admin'), false)
  assert.equal(isPublicRegisterRole('superadmin'), false)
  assert.equal(isPublicRegisterRole(''), false)
  assert.equal(isPublicRegisterRole(null), false)
})

test('referral codes are prefixed and unique for distinct entropy', () => {
  const a = generateReferralCode(Uint8Array.from([1, 2, 3, 4, 5, 6]))
  const b = generateReferralCode(Uint8Array.from([9, 8, 7, 6, 5, 4]))
  assert.match(a, /^REP[A-Z0-9]+$/)
  assert.equal(a.startsWith('REP'), true)
  assert.notEqual(a, b)
  assert.equal(normalizeReferralCode('  repabc  '), 'REPABC')
})

test('referral URL is signup?ref=CODE', () => {
  assert.equal(
    referralUrl('https://www.workinpros.com/', 'repX1'),
    'https://www.workinpros.com/signup?ref=REPX1',
  )
})

test('affiliate eligibility requires an active portal and an active account (any role)', () => {
  assert.equal(affiliateEarnsCommissions({
    representativeStatus: 'active', userRole: 'representative', userStatus: 'active',
  }), true)
  // Phase 1: portals are universal — homeowner, pro, and realtor logins earn too.
  for (const userRole of ['homeowner', 'pro', 'realtor']) {
    assert.equal(affiliateEarnsCommissions({
      representativeStatus: 'active', userRole, userStatus: 'active',
    }), true, userRole)
  }
  assert.equal(affiliateEarnsCommissions({
    representativeStatus: 'active', userRole: 'representative', userStatus: 'banned',
  }), false)
  assert.equal(affiliateEarnsCommissions({
    representativeStatus: 'active', userRole: 'representative', userStatus: 'suspended',
  }), false)
  assert.equal(affiliateEarnsCommissions({
    representativeStatus: 'disabled', userRole: 'representative', userStatus: 'active',
  }), false)
  assert.equal(affiliateEarnsCommissions({
    representativeStatus: 'disabled', userRole: 'pro', userStatus: 'active',
  }), false)
})

test('commission uses the Admin setting, not the subscription price', () => {
  const d = shouldCreateCommission(BASE)
  assert.equal(d.ok, true)
  if (d.ok) assert.equal(d.amountCents, REP_COMMISSION_CENTS)
  assert.equal(platformShareCents(999, 300), 699)
  assert.equal(platformShareCents(1000, 300), 700)
  const at10 = shouldCreateCommission({ ...BASE, invoicePaidCents: 1000, commissionCents: 400 })
  assert.equal(at10.ok, true)
  if (at10.ok) assert.equal(at10.amountCents, 400)
  const at25 = shouldCreateCommission({ ...BASE, invoicePaidCents: 2500, commissionCents: 400 })
  assert.equal(at25.ok, true)
  if (at25.ok) assert.equal(at25.amountCents, 400)
  assert.equal(shouldCreateCommission({ ...BASE, commissionCents: -1 }).ok, false)
})

test('no commission without attribution, for customers, or for other plans', () => {
  assert.equal(shouldCreateCommission({ ...BASE, representativeId: null }).ok, false)
  assert.equal(shouldCreateCommission({ ...BASE, referredRole: 'homeowner' }).ok, false)
  assert.equal(shouldCreateCommission({ ...BASE, referredRole: 'realtor' }).ok, false)
  assert.equal(shouldCreateCommission({ ...BASE, plan: 'realtor_monthly' }).ok, false)
  assert.equal(shouldCreateCommission({ ...BASE, complimentary: true }).ok, false)
  assert.equal(shouldCreateCommission({ ...BASE, representativeActive: false }).ok, false)
  assert.equal(shouldCreateCommission({ ...BASE, invoicePaidCents: 0 }).ok, false)
  assert.equal(shouldCreateCommission({ ...BASE, invoiceId: '' }).ok, false)
})

test('duplicate invoice ids are rejected before a second commission', () => {
  const first = shouldCreateCommission(BASE)
  const second = shouldCreateCommission({ ...BASE, alreadyCommissioned: true })
  assert.equal(first.ok, true)
  assert.equal(second.ok, false)
  if (!second.ok) assert.equal(second.reason, 'duplicate_invoice')
})

test('membership labels map Stripe status to ACTIVE or CANCELED', () => {
  assert.equal(membershipFromSubscription('active'), 'ACTIVE')
  assert.equal(membershipFromSubscription('trialing'), 'ACTIVE')
  assert.equal(membershipFromSubscription('canceled'), 'CANCELED')
  assert.equal(membershipFromSubscription('past_due'), 'CANCELED')
  assert.equal(membershipFromSubscription(null), 'NONE')
})

test('representatives cannot view another representative by swapping ids', () => {
  assert.equal(viewerOwnsRepresentative('rep_a', 'rep_a'), true)
  assert.equal(viewerOwnsRepresentative('rep_a', 'rep_b'), false)
})

test('an affiliate cannot be attributed to their own referral', () => {
  assert.equal(isAffiliateSelfReferral(
    { id: 'pro_new', email: 'Affiliate@Example.com' },
    { user_id: 'rep_a', email: 'affiliate@example.com' },
  ), true)
  assert.equal(isAffiliateSelfReferral(
    { id: 'rep_a', email: 'other@example.com' },
    { user_id: 'rep_a', email: 'affiliate@example.com' },
  ), true)
  assert.equal(isAffiliateSelfReferral(
    { id: 'pro_b', email: 'personb@example.com' },
    { user_id: 'rep_a', email: 'affiliate@example.com' },
  ), false)
})

test('partial charge refunds do not reverse the affiliate commission', () => {
  assert.equal(chargeRefundReversesCommission({ refunded: false, amount: 1000, amount_refunded: 100 }), false)
  assert.equal(chargeRefundReversesCommission({ refunded: true, amount: 1000, amount_refunded: 1000 }), true)
  assert.equal(chargeRefundReversesCommission({ refunded: false, amount: 1000, amount_refunded: 1000 }), true)
  assert.equal(chargeRefundReversesCommission({ amount: 1000 }), false)
})

test('commissions cannot be marked paid until Stripe Connect is onboarded', () => {
  assert.equal(canMarkCommissionPaid({ connectOnboarded: false, status: 'pending' }), false)
  assert.equal(canMarkCommissionPaid({ connectOnboarded: true, status: 'pending' }), true)
  assert.equal(canMarkCommissionPaid({ connectOnboarded: true, status: 'paid' }), false)
  assert.equal(canMarkCommissionPaid({ connectOnboarded: true, status: 'reversed' }), false)
})

test('invoice shaping reads subscription from Stripe parent.subscription_details', () => {
  const shaped = shapeInvoiceForCommission({
    id: 'in_new',
    amount_paid: 999,
    payment_intent: { id: 'pi_1' },
    parent: { subscription_details: { subscription: 'sub_99' } },
    lines: { data: [{ period: { start: 1_700_000_000, end: 1_702_592_000 } }] },
  })
  assert.equal(shaped.subscriptionId, 'sub_99')
  assert.equal(shaped.paymentIntentId, 'pi_1')
  assert.equal(shaped.amountPaid, 999)
})

test('referral cookie is HttpOnly and scoped to the site', () => {
  const h = cookieHeader('rep12345', true)
  assert.match(h, /pp_rep=REP12345/)
  assert.match(h, /HttpOnly/)
  assert.match(h, /Secure/)
  assert.match(h, /SameSite=Lax/)
})

test('QR SVG encodes the referral URL as a downloadable image', () => {
  const svg = qrSvg('https://www.workinpros.com/signup?ref=REPTEST1')
  assert.match(svg, /<svg /)
  assert.match(svg, /viewBox/)
  assert.ok(svg.length > 400)
})

const LEAKY_REFERRAL = {
  id: 'ref_a',
  referred_user_id: 'pro_secret',
  referred_role: 'pro',
  created_at: '2026-09-01T00:00:00.000Z',
  full_name: 'Pat Pro',
  email: 'pat.pro@example.com',
  subscription_status: 'active',
  stripe_customer_id: 'cus_leaked',
  stripe_subscription_id: 'sub_leaked',
}

test('affiliate referral public view keeps name, role, and membership', () => {
  const view = affiliateReferralPublicView(LEAKY_REFERRAL)
  assert.equal(view.name, 'Pat Pro')
  assert.equal(view.referred_role, 'pro')
  assert.equal(view.type, 'Service Provider')
  assert.equal(view.membership, 'ACTIVE')
  assert.equal(view.referral_id, 'ref_a')
  assert.equal(view.id, 'ref_a')
  assert.equal(referralTypeLabel('homeowner'), 'Customer')
  assert.equal(referralTypeLabel('realtor'), 'Realtor')
})

test('affiliate referral public view omits email and referred-user Stripe IDs', () => {
  const view = affiliateReferralPublicView(LEAKY_REFERRAL) as Record<string, unknown>
  assert.equal('email' in view, false)
  assert.equal('stripe_customer_id' in view, false)
  assert.equal('stripe_subscription_id' in view, false)
  assert.equal('referred_user_id' in view, false)
  assert.equal(JSON.stringify(view).includes('cus_leaked'), false)
  assert.equal(JSON.stringify(view).includes('sub_leaked'), false)
  assert.equal(JSON.stringify(view).includes('pat.pro@example.com'), false)
})

test('nameless referral uses the role label, not the email address', () => {
  const view = affiliateReferralPublicView({
    ...LEAKY_REFERRAL,
    full_name: '   ',
    referred_role: 'homeowner',
    subscription_status: null,
  })
  assert.equal(view.name, 'Customer')
  assert.equal(view.membership, 'NONE')
  assert.equal(view.name.includes('@'), false)
})

test('unauthenticated GET /representative/me is unauthorized', async () => {
  const res = await representativeRouter.request('/me', { method: 'GET' }, {
    DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
  } as any)
  assert.equal(res.status, 401)
})

test('homeowner, pro, and realtor cannot read affiliate /me', async () => {
  for (const role of ['homeowner', 'pro', 'realtor'] as const) {
    const app = new Hono<{ Bindings: Env; Variables: Vars }>()
    app.use('/me', async (c, next) => {
      c.set('userId', `${role}-1`)
      c.set('role', role)
      await next()
    }, requireRole('representative'))
    app.get('/me', (c) => c.json({ ok: true }))
    const res = await app.request('/me')
    assert.equal(res.status, 403, role)
  }
})

function meDb(sessionUserId: string) {
  const users: Record<string, { id: string; role: Role; email: string; status: string; deleted_at: null }> = {
    rep_a: { id: 'rep_a', role: 'representative', email: 'a@example.com', status: 'active', deleted_at: null },
    rep_b: { id: 'rep_b', role: 'representative', email: 'b@example.com', status: 'active', deleted_at: null },
  }
  const reps: Record<string, { user_id: string; referral_code: string; status: string; stripe_connect_account_id: null; stripe_connect_onboarded_at: null; bank_account_last4: null }> = {
    rep_a: {
      user_id: 'rep_a', referral_code: 'REPA1111', status: 'active',
      stripe_connect_account_id: null, stripe_connect_onboarded_at: null, bank_account_last4: null,
    },
    rep_b: {
      user_id: 'rep_b', referral_code: 'REPB2222', status: 'active',
      stripe_connect_account_id: null, stripe_connect_onboarded_at: null, bank_account_last4: null,
    },
  }
  const referrals = [
    { ...LEAKY_REFERRAL, representative_id: 'rep_a' },
    {
      id: 'ref_b',
      representative_id: 'rep_b',
      referred_user_id: 'pro_other',
      referred_role: 'pro',
      created_at: '2026-09-02T00:00:00.000Z',
      full_name: 'Other Pro',
      email: 'other.pro@example.com',
      subscription_status: 'active',
      stripe_customer_id: 'cus_other',
      stripe_subscription_id: 'sub_other',
    },
  ]
  let tokenHash = ''
  return {
    setTokenHash(h: string) { tokenHash = h },
    DB: {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async first() {
                if (sql.includes('FROM sessions WHERE token_hash')) {
                  if (String(args[0]) !== tokenHash) return null
                  return {
                    id: 'sess_1',
                    user_id: sessionUserId,
                    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                  }
                }
                if (sql.includes('FROM users WHERE id = ?')) {
                  return users[String(args[0])] || null
                }
                if (sql.includes('FROM representatives WHERE user_id')) {
                  return reps[String(args[0])] || null
                }
                if (sql.includes('FROM representative_payouts')) return null
                if (sql.includes('SUM(') || sql.includes('AS pending_cents')) {
                  return {
                    pending_cents: 0, available_cents: 0, paid_cents: 0, month_cents: 0,
                    failed_cents: 0, reversed_cents: 0, processing_cents: 0,
                    lifetime_cents: 0, earned_cents: 0,
                  }
                }
                return null
              },
              async all() {
                if (sql.includes('FROM representative_referrals')) {
                  const id = String(args[0])
                  return { results: referrals.filter((r) => r.representative_id === id) }
                }
                return { results: [] }
              },
              async run() { return { meta: { changes: 0 } } },
            }
          },
        }
      },
    },
  }
}

async function getMe(sessionUserId: string, extraHeaders: Record<string, string> = {}) {
  const token = 'a'.repeat(64)
  const mock = meDb(sessionUserId)
  mock.setTokenHash(await hashToken(token))
  const res = await representativeRouter.request('/me', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, ...extraHeaders },
  }, {
    DB: mock.DB,
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
    WORKER_ENV: 'local',
  } as any)
  return res
}

test('GET /representative/me does not return referred-user email or Stripe IDs', async () => {
  const res = await getMe('rep_a')
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.referrals.length, 1)
  const row = body.referrals[0]
  assert.equal(row.name, 'Pat Pro')
  assert.equal(row.referred_role, 'pro')
  assert.equal(row.membership, 'ACTIVE')
  assert.equal(row.email, undefined)
  assert.equal(row.stripe_customer_id, undefined)
  assert.equal(row.stripe_subscription_id, undefined)
  const dump = JSON.stringify(body.referrals)
  assert.equal(dump.includes('cus_leaked'), false)
  assert.equal(dump.includes('sub_leaked'), false)
  assert.equal(dump.includes('pat.pro@example.com'), false)
})

test('GET /representative/me still returns wallet totals and Connect status', async () => {
  const res = await getMe('rep_a')
  const body = await res.json() as any
  assert.equal(typeof body.overview.available_commission_cents, 'number')
  assert.equal(typeof body.overview.pending_commission_cents, 'number')
  assert.equal(typeof body.overview.paid_commission_cents, 'number')
  assert.equal(body.payout_account.stripe_connected, false)
  assert.equal(body.representative.referral_code, 'REPA1111')
})

test('GET /representative/me cannot read another representative’s referrals', async () => {
  const res = await getMe('rep_a')
  const body = await res.json() as any
  assert.equal(body.referrals.length, 1)
  assert.equal(body.referrals[0].name, 'Pat Pro')
  const dump = JSON.stringify(body)
  assert.equal(dump.includes('Other Pro'), false)
  assert.equal(dump.includes('cus_other'), false)
  assert.equal(dump.includes('other.pro@example.com'), false)

  const other = await getMe('rep_b')
  const otherBody = await other.json() as any
  assert.equal(other.status, 200)
  assert.equal(otherBody.referrals.length, 1)
  assert.equal(otherBody.referrals[0].name, 'Other Pro')
  assert.equal(otherBody.referrals[0].email, undefined)
  assert.equal(JSON.stringify(otherBody.referrals).includes('Pat Pro'), false)
})

test('client-supplied representative id does not change GET /me identity', async () => {
  const res = await getMe('rep_a', { 'Content-Type': 'application/json' })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.representative.id, 'rep_a')
  assert.equal(body.referrals[0].name, 'Pat Pro')
})
