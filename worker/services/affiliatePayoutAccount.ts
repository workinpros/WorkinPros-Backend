// Phase 2: Stripe Connect payout-account status for affiliates.
// Integer last4 only. Phase 3 withdrawal lives in affiliateWithdraw.ts.

export type PayoutAccountStatus = 'not_started' | 'incomplete' | 'connected'

export type PayoutAccountView = {
  status: PayoutAccountStatus
  stripe_connected: boolean
  bank_last4: string | null
  label: string
  cta: 'setup' | 'finish' | 'manage' | null
}

/** Keep only the last four digits. Never store a full account or routing number. */
export function safeBankLast4(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '')
  if (digits.length < 4) return null
  return digits.slice(-4)
}

export function hasRealConnectAccount(accountId: string | null | undefined): boolean {
  const id = String(accountId || '').trim()
  return !!id && id !== 'acct_stub'
}

/** Session identity wins. Client-supplied representative / Stripe IDs are never authority. */
export function sessionConnectIdentity(
  sessionUserId: string,
  clientBody: unknown,
): { userId: string; ignoredClientAccountId: boolean; ignoredClientRepresentativeId: boolean } {
  const body = (clientBody && typeof clientBody === 'object') ? clientBody as Record<string, unknown> : {}
  const clientAccount = String(body.accountId || body.account_id || body.stripe_account_id || body.stripeAccountId || '')
  const clientRep = String(body.representativeId || body.representative_id || body.userId || body.user_id || '')
  return {
    userId: sessionUserId,
    ignoredClientAccountId: !!clientAccount,
    ignoredClientRepresentativeId: !!(clientRep && clientRep !== sessionUserId),
  }
}

export function reuseConnectAccountId(existingId: string | null | undefined): string | undefined {
  return hasRealConnectAccount(existingId) ? String(existingId) : undefined
}

/** Open any hosted Stripe URL the server returned, including Express Dashboard management. */
export function shouldOpenStripeHostedFlow(result: {
  url?: string | null
  payout_account?: { status?: string | null } | null
} | null | undefined): boolean {
  return typeof result?.url === 'string' && result.url.length > 0
}

/** Navigate only when the server returned a Stripe URL. Otherwise the caller shows an error. */
export function openReturnedStripeFlow(
  result: {
    url?: string | null
    payout_account?: { status?: string | null } | null
  } | null | undefined,
  navigate: (url: string) => void,
): boolean {
  if (!shouldOpenStripeHostedFlow(result) || typeof result?.url !== 'string') return false
  navigate(result.url)
  return true
}

export function payoutAccountView(input: {
  stripeAccountId?: string | null
  onboardedAt?: string | null
  bankLast4?: string | null
}): PayoutAccountView {
  const last4 = safeBankLast4(input.bankLast4)
  if (!hasRealConnectAccount(input.stripeAccountId)) {
    return {
      status: 'not_started',
      stripe_connected: false,
      bank_last4: null,
      label: 'Payout account not set up',
      cta: 'setup',
    }
  }
  if (!input.onboardedAt) {
    return {
      status: 'incomplete',
      stripe_connected: false,
      bank_last4: last4,
      label: 'Finish payout setup',
      cta: 'finish',
    }
  }
  return {
    status: 'connected',
    stripe_connected: true,
    bank_last4: last4,
    label: 'Payout account connected',
    cta: 'manage',
  }
}

/** account.updated must never move affiliate money. */
export function accountUpdatedMovesMoney(): false {
  return false
}

export const AFFILIATE_CONNECT_RETURN_PATH = '/affiliate-dashboard?connect=complete'
export const AFFILIATE_CONNECT_REFRESH_PATH = '/affiliate-dashboard?connect=refresh'

export const AFFILIATE_CONNECT_USER_ERRORS = {
  unauthenticated: 'Not authenticated',
  forbidden: 'Forbidden',
  missingProfile: 'Affiliate profile missing',
  disabled: 'This affiliate account is disabled',
  stripeUnavailable: 'Payout setup is not available right now. Please try again later.',
  stripeFailed: 'Could not start payout setup. Please try again.',
  manageFailed: 'Could not open payout account management. Please try again.',
  refreshFailed: 'Could not refresh payout account status. Please try again.',
} as const

/** Locked program terms: a withdrawal (manual tap or the monthly automatic
 * run) needs at least $15 of AVAILABLE commission. */
export const AFFILIATE_MIN_WITHDRAW_CENTS = 1500

export const AFFILIATE_WITHDRAW_USER_ERRORS = {
  unauthenticated: 'Not authenticated',
  forbidden: 'Forbidden',
  missingProfile: 'Affiliate profile missing',
  disabled: 'This affiliate account is disabled',
  notConnected: 'Your payout account needs attention before you can withdraw.',
  incomplete: 'Your payout account needs attention before you can withdraw.',
  noBalance: 'You have no available balance to withdraw.',
  belowMinimum: 'You need at least $15 available to withdraw.',
  stripeUnavailable: 'Withdrawals are not available right now. Please try again later.',
  stripeFailed: "We couldn't process your withdrawal. Your available balance has not been lost.",
} as const

/** Client amount/balance/destination are never authority. Server available cents only. */
export function serverWithdrawalCents(availableCents: number, _clientBody?: unknown): number {
  const n = Math.floor(Number(availableCents) || 0)
  return n > 0 ? n : 0
}

export function clientTriedToSetWithdrawal(clientBody: unknown): boolean {
  if (!clientBody || typeof clientBody !== 'object') return false
  const body = clientBody as Record<string, unknown>
  return [
    'amount', 'amount_cents', 'amountCents', 'balance', 'available', 'available_cents',
    'accountId', 'account_id', 'stripe_account_id', 'stripeAccountId', 'destination',
    'representativeId', 'representative_id',
  ].some((k) => body[k] != null && body[k] !== '')
}

export function withdrawButtonEnabled(input: {
  connected: boolean
  availableCents: number
}): boolean {
  return !!input.connected && serverWithdrawalCents(input.availableCents) >= AFFILIATE_MIN_WITHDRAW_CENTS
}

export function ledgerKeyPayoutSubmitted(payoutId: string): string {
  return `payout-submitted:${payoutId}`
}

export function ledgerKeyPayoutPaid(payoutId: string): string {
  return `payout-paid:${payoutId}`
}

/** Matches existing commission_* ledger actions (created / released / reversed / paid). */
export function ledgerKeyCommissionPaid(commissionId: string): string {
  return `comm-paid:${commissionId}`
}

export function withdrawalSubmittedMessage(amountCents: number): string {
  const dollars = (serverWithdrawalCents(amountCents) / 100).toFixed(2)
  return `$${dollars} withdrawal submitted.`
}

export function affiliateTransferIdempotencyKey(payoutId: string): string {
  return `aff-withdraw-${payoutId}`
}
