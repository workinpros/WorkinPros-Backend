// Phase 2 affiliate Stripe Connect onboarding. Session identity only. No Transfers or Payouts.

import type { Env } from '../types'
import {
  getRepresentativeByUserId, setRepresentativeConnectAccount,
} from '../db/queries'
import {
  AFFILIATE_CONNECT_REFRESH_PATH,
  AFFILIATE_CONNECT_RETURN_PATH,
  AFFILIATE_CONNECT_USER_ERRORS,
  hasRealConnectAccount,
  payoutAccountView,
  reuseConnectAccountId,
  sessionConnectIdentity,
  type PayoutAccountView,
} from './affiliatePayoutAccount'
import {
  createConnectOnboarding, hasStripe, inspectConnectPayoutAccount,
} from './stripe'

export type AffiliateConnectResult =
  | { ok: true; url: string; payout_account: PayoutAccountView }
  | { ok: false; status: 403 | 404 | 503; error: string }

export type AffiliateConnectRefresh =
  | { ok: true; payout_account: PayoutAccountView }
  | { ok: false; status: 404 | 503; error: string }

function payoutUrls(origin: string) {
  const base = origin.replace(/\/$/, '')
  return {
    returnUrl: `${base}${AFFILIATE_CONNECT_RETURN_PATH}`,
    refreshUrl: `${base}${AFFILIATE_CONNECT_REFRESH_PATH}`,
  }
}

async function persistInspection(
  env: Env, userId: string, accountId: string,
) {
  const existing = await getRepresentativeByUserId(env.DB, userId)
  const info = hasStripe(env)
    ? await inspectConnectPayoutAccount(env, accountId)
    : { fetched: false, onboarded: false, bankLast4: null, accountId, payoutsEnabled: false, detailsSubmitted: false }

  if (!info.fetched) {
    // Keep known status. Only write the Connect account id when this affiliate has none yet.
    if (!hasRealConnectAccount(existing?.stripe_connect_account_id)) {
      await setRepresentativeConnectAccount(env.DB, userId, accountId, false)
    }
    return payoutAccountView({
      stripeAccountId: hasRealConnectAccount(existing?.stripe_connect_account_id) ? existing?.stripe_connect_account_id : accountId,
      onboardedAt: existing?.stripe_connect_onboarded_at,
      bankLast4: existing?.bank_account_last4,
    })
  }

  await setRepresentativeConnectAccount(env.DB, userId, accountId, info.onboarded, info.bankLast4
    ? { bankLast4: info.bankLast4 }
    : undefined)
  return payoutAccountView({
    stripeAccountId: accountId,
    onboardedAt: info.onboarded ? (existing?.stripe_connect_onboarded_at || '1') : null,
    bankLast4: info.bankLast4 || existing?.bank_account_last4,
  })
}

/** Create or reuse one Connect account and return Stripe's hosted onboarding URL. */
export async function startAffiliateConnectOnboarding(
  env: Env,
  opts: { userId: string; email: string; origin: string; clientBody?: unknown },
): Promise<AffiliateConnectResult> {
  sessionConnectIdentity(opts.userId, opts.clientBody)
  const rep = await getRepresentativeByUserId(env.DB, opts.userId)
  if (!rep) return { ok: false, status: 404, error: AFFILIATE_CONNECT_USER_ERRORS.missingProfile }
  if (rep.status !== 'active') return { ok: false, status: 403, error: AFFILIATE_CONNECT_USER_ERRORS.disabled }
  if (!hasStripe(env)) return { ok: false, status: 503, error: AFFILIATE_CONNECT_USER_ERRORS.stripeUnavailable }

  const managing = hasRealConnectAccount(rep.stripe_connect_account_id) && !!rep.stripe_connect_onboarded_at
  const { returnUrl, refreshUrl } = payoutUrls(opts.origin)
  try {
    const { url, accountId } = await createConnectOnboarding(env, {
      accountId: reuseConnectAccountId(rep.stripe_connect_account_id),
      email: opts.email,
      returnUrl,
      refreshUrl,
    })
    if (!hasRealConnectAccount(accountId)) {
      return { ok: false, status: 503, error: AFFILIATE_CONNECT_USER_ERRORS.stripeUnavailable }
    }
    const payout_account = await persistInspection(env, opts.userId, accountId)
    return { ok: true, url, payout_account }
  } catch {
    return {
      ok: false,
      status: 503,
      error: managing
        ? AFFILIATE_CONNECT_USER_ERRORS.manageFailed
        : AFFILIATE_CONNECT_USER_ERRORS.stripeFailed,
    }
  }
}

export async function refreshAffiliateConnectStatus(
  env: Env, userId: string,
): Promise<AffiliateConnectRefresh> {
  const rep = await getRepresentativeByUserId(env.DB, userId)
  if (!rep) return { ok: false, status: 404, error: AFFILIATE_CONNECT_USER_ERRORS.missingProfile }
  if (!hasRealConnectAccount(rep.stripe_connect_account_id)) {
    return {
      ok: true,
      payout_account: payoutAccountView({ stripeAccountId: null, onboardedAt: null, bankLast4: null }),
    }
  }
  if (!hasStripe(env)) {
    return {
      ok: true,
      payout_account: payoutAccountView({
        stripeAccountId: rep.stripe_connect_account_id,
        onboardedAt: rep.stripe_connect_onboarded_at,
        bankLast4: rep.bank_account_last4,
      }),
    }
  }
  try {
    const payout_account = await persistInspection(env, userId, String(rep.stripe_connect_account_id))
    return { ok: true, payout_account }
  } catch {
    return { ok: false, status: 503, error: AFFILIATE_CONNECT_USER_ERRORS.refreshFailed }
  }
}

/**
 * account.updated: refresh onboarding/payout eligibility for the owning affiliate only.
 * Does not transfer, payout, or change commission rows.
 */
export async function syncRepresentativeConnectFromAccountUpdated(
  env: Env, accountId: string,
): Promise<{ updated: boolean; transferred: false }> {
  if (!hasRealConnectAccount(accountId)) return { updated: false, transferred: false }
  const row = await env.DB.prepare(
    'SELECT user_id FROM representatives WHERE stripe_connect_account_id = ?',
  ).bind(accountId).first<{ user_id: string }>()
  if (!row?.user_id) return { updated: false, transferred: false }
  await persistInspection(env, row.user_id, accountId)
  return { updated: true, transferred: false }
}
