// Representative portal: dashboard, referral cookie resolve, Stripe Connect onboarding.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { rateLimit } from '../middleware/rateLimit'
import { publicOrigin } from '../services/origin'
import {
  affiliateReferralPublicView, cookieHeader, generateReferralCode, membershipFromSubscription,
  normalizeReferralCode, referralUrl, REP_COOKIE,
} from '../services/representative'
import { ensureAffiliatePortal, resolveAffiliatePortal } from '../services/affiliatePortal'
import { qrSvg } from '../services/qrSvg'
import { payoutAccountView, withdrawButtonEnabled } from '../services/affiliatePayoutAccount'
import {
  refreshAffiliateConnectStatus, startAffiliateConnectOnboarding,
} from '../services/affiliateConnect'
import { withdrawAffiliateAvailable } from '../services/affiliateWithdraw'
import { releaseDueCommissions } from '../services/repCommission'
import { publicAffiliateProgram, resolveAffiliateCommissionCents } from '../services/affiliateCommissionSetting'
import {
  getProcessingPayoutForRepresentative, getRepresentativeByCode,
  listRepresentativeCommissions, listRepresentativeReferrals, representativeCommissionTotals,
} from '../db/queries'

export const representativeRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

function cookieSecureFromReq(c: { req: { url: string } }): boolean {
  try { return new URL(c.req.url).protocol === 'https:' } catch { return true }
}

// Public: persist ?ref= codes and classify representative vs realtor codes.
representativeRouter.get('/resolve', rateLimit({ max: 60, windowMs: 60_000, key: 'rep-resolve' }), async (c) => {
  const code = normalizeReferralCode(c.req.query('code') || c.req.query('ref') || '')
  if (!code) return c.json({ kind: 'none' })
  const rep = await getRepresentativeByCode(c.env.DB, code)
  if (rep && rep.status === 'active' && rep.user_status === 'active') {
    c.header('Set-Cookie', cookieHeader(rep.referral_code, cookieSecureFromReq(c)))
    return c.json({
      kind: 'representative',
      code: rep.referral_code,
      url: referralUrl(publicOrigin(c.env), rep.referral_code),
    })
  }
  return c.json({ kind: 'none' })
})

// Public: current affiliate commission. Amount comes from Admin config, not a hardcoded dollar.
representativeRouter.get('/program', rateLimit({ max: 60, windowMs: 60_000, key: 'rep-program' }), async (c) => {
  const setting = await resolveAffiliateCommissionCents(c.env.DB)
  if (!setting.ok) return c.json({ error: 'Affiliate program is unavailable' }, 503)
  return c.json(publicAffiliateProgram(setting.amountCents))
})

// Phase 1: the affiliate portal belongs to every account. Any signed-in user
// may use these routes; each handler resolves the person's one portal.
representativeRouter.use('/me', sessionGuard)
representativeRouter.use('/me/*', sessionGuard)
representativeRouter.use('/connect', sessionGuard)
representativeRouter.use('/connect/*', sessionGuard)
representativeRouter.use('/withdraw', sessionGuard)
representativeRouter.use('/withdraw/*', sessionGuard)
representativeRouter.use('/qr', sessionGuard)

representativeRouter.get('/me', async (c) => {
  const rep = await ensureAffiliatePortal(c.env.DB, c.get('userId'))
  if (!rep) return c.json({ error: 'Affiliate profile missing' }, 404)
  const userId = rep.user_id
  try { await releaseDueCommissions(c.env, userId) } catch { /* balances still use release_at */ }
  const [referrals, commissions, totals, processingPayout] = await Promise.all([
    listRepresentativeReferrals(c.env.DB, userId),
    listRepresentativeCommissions(c.env.DB, userId),
    representativeCommissionTotals(c.env.DB, userId),
    getProcessingPayoutForRepresentative(c.env.DB, userId),
  ])
  const customers = referrals.filter((r) => r.referred_role === 'homeowner')
  const providers = referrals.filter((r) => r.referred_role === 'pro')
  const activeProviders = providers.filter((r) => membershipFromSubscription(r.subscription_status) === 'ACTIVE')
  const canceledProviders = providers.filter((r) => membershipFromSubscription(r.subscription_status) === 'CANCELED')
  const origin = publicOrigin(c.env)
  const url = referralUrl(origin, rep.referral_code)
  const payoutAccount = payoutAccountView({
    stripeAccountId: rep.stripe_connect_account_id,
    onboardedAt: rep.stripe_connect_onboarded_at,
    bankLast4: rep.bank_account_last4,
  })
  const withdrawalInProgress = !!processingPayout
  return c.json({
    representative: {
      id: userId,
      referral_code: rep.referral_code,
      referral_url: url,
      status: rep.status,
      stripe_status: payoutAccount.label,
      stripe_connected: payoutAccount.stripe_connected,
    },
    payout_account: {
      ...payoutAccount,
      withdrawal_in_progress: withdrawalInProgress,
      can_withdraw: withdrawButtonEnabled({
        connected: payoutAccount.stripe_connected,
        availableCents: totals.available_cents,
      }) || (payoutAccount.stripe_connected && withdrawalInProgress),
    },
    overview: {
      total_customers: customers.length,
      total_providers: providers.length,
      active_providers: activeProviders.length,
      canceled_providers: canceledProviders.length,
      month_commission_cents: totals.month_cents,
      lifetime_commission_cents: totals.lifetime_cents,
      pending_commission_cents: totals.pending_cents,
      available_commission_cents: totals.available_cents,
      frozen_commission_cents: totals.frozen_cents,
      paid_commission_cents: totals.paid_cents,
      processing_commission_cents: totals.processing_cents,
      lifetime_earned_cents: totals.earned_cents,
      lifetime_reversed_cents: totals.reversed_cents,
    },
    referrals: referrals.map((r) => affiliateReferralPublicView(r)),
    commissions: commissions.map((row) => ({
      id: row.id,
      service_provider_id: row.service_provider_id,
      provider_name: row.provider_name,
      amount_cents: row.amount_cents,
      status: row.status,
      stripe_invoice_id: row.stripe_invoice_id,
      billing_period_start: row.billing_period_start,
      billing_period_end: row.billing_period_end,
      created_at: row.created_at,
      paid_at: row.paid_at,
      release_at: row.release_at,
    })),
  })
})

representativeRouter.get('/qr', async (c) => {
  const rep = await ensureAffiliatePortal(c.env.DB, c.get('userId'))
  if (!rep) return c.json({ error: 'Affiliate profile missing' }, 404)
  const url = referralUrl(publicOrigin(c.env), rep.referral_code)
  const svg = qrSvg(url)
  return new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Content-Disposition': `attachment; filename="workinpros-${rep.referral_code}.svg"`,
      'Cache-Control': 'private, max-age=300',
    },
  })
})

representativeRouter.post('/connect/onboard', rateLimit({ max: 10, windowMs: 60_000, key: 'rep-connect-onboard' }), async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const rep = await resolveAffiliatePortal(c.env.DB, c.get('userId'))
  if (!rep) return c.json({ error: 'Affiliate profile missing' }, 404)
  const result = await startAffiliateConnectOnboarding(c.env, {
    userId: rep.user_id,
    email: c.get('email'),
    origin: publicOrigin(c.env),
    clientBody: body,
  })
  if (!result.ok) return c.json({ error: result.error }, result.status)
  return c.json({ url: result.url, payout_account: result.payout_account, onboarded: result.payout_account.stripe_connected })
})

representativeRouter.post('/connect/refresh', rateLimit({ max: 20, windowMs: 60_000, key: 'rep-connect-refresh' }), async (c) => {
  const rep = await resolveAffiliatePortal(c.env.DB, c.get('userId'))
  if (!rep) return c.json({ error: 'Affiliate profile missing' }, 404)
  const result = await refreshAffiliateConnectStatus(c.env, rep.user_id)
  if (!result.ok) return c.json({ error: result.error }, result.status)
  return c.json({
    stripe_connected: result.payout_account.stripe_connected,
    payout_account: result.payout_account,
  })
})

representativeRouter.post('/withdraw', rateLimit({ max: 8, windowMs: 60_000, key: 'rep-withdraw' }), async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const rep = await resolveAffiliatePortal(c.env.DB, c.get('userId'))
  if (!rep) return c.json({ error: 'Affiliate profile missing' }, 404)
  const result = await withdrawAffiliateAvailable(c.env, {
    userId: rep.user_id,
    clientBody: body,
  })
  if (!result.ok) return c.json({ error: result.error }, result.status)
  return c.json({
    ok: true,
    amount_cents: result.amount_cents,
    commission_count: result.commission_count,
    payout_status: result.payout_status,
  })
})

export function readRepCookie(header: string | undefined): string | null {
  const raw = header ?? ''
  let httpOnly: string | null = null
  let jsBackup: string | null = null
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    let val: string | null
    try { val = decodeURIComponent(v.join('=') || '') || null } catch { val = v.join('=') || null }
    if (k === REP_COOKIE) httpOnly = val
    if (k === 'pp_rep_js') jsBackup = val
  }
  return httpOnly || jsBackup
}
