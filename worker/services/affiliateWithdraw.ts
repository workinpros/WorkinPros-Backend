// Phase 3: manual withdrawal of AVAILABLE affiliate commissions.
// Session identity only. Server computes the amount. One Stripe Transfer per payout id.

import type { Env } from '../types'
import {
  beginPayoutTransfer,
  claimAvailableCommissionsForPayout,
  getProcessingPayoutForRepresentative,
  getRepresentativeByUserId,
  getRepresentativePayout,
  getRepresentativePayoutByTransferId,
  stampPayoutDestinationIfUnset,
  clearRefundDuringTransferReason,
  deletePayoutItemsForPayout,
  insertLedgerEvent,
  insertManualPayout,
  insertPayoutItems,
  listCommissionsForPayout,
  listCommissionsRefundedDuringTransfer,
  markPayoutCommissionsPaid,
  nowIso,
  notificationExistsWithPayloadValue,
  releaseProcessingCommissions,
  representativeCommissionTotals, listRepresentativesDueAutoPayout, AUTO_PAYOUT_LIMIT,
  reverseCommissionsRefundedDuringTransfer,
  updateRepresentativePayout,
} from '../db/queries'
import { createNotification } from './notify'
import { releaseDueCommissions } from './repCommission'
import { refreshAffiliateConnectStatus } from './affiliateConnect'
import {
  AFFILIATE_WITHDRAW_USER_ERRORS,
  hasRealConnectAccount,
  ledgerKeyCommissionPaid,
  ledgerKeyPayoutPaid,
  ledgerKeyPayoutSubmitted,
  serverWithdrawalCents,
  sessionConnectIdentity,
  AFFILIATE_MIN_WITHDRAW_CENTS,
} from './affiliatePayoutAccount'
import {
  cents,
  ledgerKeyRefundAfterPayout,
  ledgerKeyReversed,
  payoutTransferAttempted,
  REFUND_DURING_TRANSFER_REASON,
} from './affiliateLedger'
import { inspectConnectPayoutAccount, isLive, transferAffiliateAvailableBalance } from './stripe'

export type AffiliateWithdrawResult =
  | { ok: true; amount_cents: number; commission_count: number; payout_status: 'paid' | 'processing' }
  | { ok: false; status: 403 | 404 | 409 | 400 | 503; error: string }

function commissionSum(rows: Array<{ amount_cents?: number }>): number {
  return rows.reduce((sum, row) => sum + cents(row.amount_cents), 0)
}

async function reverseRefundsThatMissedTheTransfer(
  env: Env,
  opts: { userId: string; payoutId: string },
): Promise<void> {
  const flagged = await listCommissionsRefundedDuringTransfer(
    env.DB, opts.userId, opts.payoutId, REFUND_DURING_TRANSFER_REASON,
  )
  if (!flagged.length) return
  const reversed = await reverseCommissionsRefundedDuringTransfer(
    env.DB, opts.userId, opts.payoutId, REFUND_DURING_TRANSFER_REASON,
  )
  if (!reversed) return
  for (const row of flagged) {
    await insertLedgerEvent(env.DB, {
      action: 'commission_reversed',
      representativeId: row.representative_id,
      commissionId: row.id,
      amountCents: cents(row.amount_cents),
      idempotencyKey: ledgerKeyReversed(row.id),
      detail: `previous=processing payout=${opts.payoutId} transfer_failed`,
    })
  }
}

async function recordRefundsAfterSuccessfulPayout(
  env: Env,
  opts: { userId: string; payoutId: string },
): Promise<void> {
  const flagged = await listCommissionsRefundedDuringTransfer(
    env.DB, opts.userId, opts.payoutId, REFUND_DURING_TRANSFER_REASON,
  )
  for (const row of flagged) {
    await insertLedgerEvent(env.DB, {
      action: 'refund_after_payout',
      representativeId: row.representative_id,
      commissionId: row.id,
      payoutId: opts.payoutId,
      amountCents: cents(row.amount_cents),
      idempotencyKey: ledgerKeyRefundAfterPayout(row.id),
      detail: `payout_left_intact previous=processing invoice=${row.stripe_invoice_id || ''}`,
    })
  }
  if (flagged.length) {
    await clearRefundDuringTransferReason(env.DB, opts.userId, opts.payoutId, REFUND_DURING_TRANSFER_REASON)
  }
}

async function failPayoutAndRestore(
  env: Env,
  opts: { userId: string; payoutId: string; reason: string },
): Promise<void> {
  await reverseRefundsThatMissedTheTransfer(env, opts)
  await deletePayoutItemsForPayout(env.DB, opts.payoutId)
  await releaseProcessingCommissions(env.DB, opts.userId, opts.payoutId)
  await updateRepresentativePayout(env.DB, opts.payoutId, opts.userId, {
    status: 'failed',
    failure_reason: opts.reason,
  }, 'processing')
}

async function markPayoutSubmitted(
  env: Env,
  opts: { userId: string; payoutId: string; amountCents: number; transferId: string; rowCount: number },
): Promise<void> {
  await updateRepresentativePayout(env.DB, opts.payoutId, opts.userId, {
    stripe_transfer_id: opts.transferId,
    amount_cents: opts.amountCents,
    commission_count: opts.rowCount,
    submitted_at: nowIso(),
  }, 'processing')
  await insertLedgerEvent(env.DB, {
    action: 'payout_submitted',
    representativeId: opts.userId,
    payoutId: opts.payoutId,
    amountCents: opts.amountCents,
    idempotencyKey: ledgerKeyPayoutSubmitted(opts.payoutId),
    detail: `transfer=${opts.transferId}`,
  })
}

async function finishPaid(
  env: Env,
  opts: { userId: string; payoutId: string; amountCents: number; transferId: string; rows: Array<{ id: string; amount_cents: number }> },
): Promise<AffiliateWithdrawResult> {
  const paidAt = nowIso()
  await recordRefundsAfterSuccessfulPayout(env, { userId: opts.userId, payoutId: opts.payoutId })
  await markPayoutSubmitted(env, {
    userId: opts.userId,
    payoutId: opts.payoutId,
    amountCents: opts.amountCents,
    transferId: opts.transferId,
    rowCount: opts.rows.length,
  })
  await markPayoutCommissionsPaid(env.DB, opts.userId, opts.payoutId, paidAt)
  await updateRepresentativePayout(env.DB, opts.payoutId, opts.userId, {
    status: 'paid',
    stripe_transfer_id: opts.transferId,
    paid_at: paidAt,
    failure_reason: null,
    amount_cents: opts.amountCents,
    commission_count: opts.rows.length,
  }, 'processing')
  await insertLedgerEvent(env.DB, {
    action: 'payout_paid',
    representativeId: opts.userId,
    payoutId: opts.payoutId,
    amountCents: opts.amountCents,
    idempotencyKey: ledgerKeyPayoutPaid(opts.payoutId),
    detail: `manual commissions=${opts.rows.length} transfer=${opts.transferId}`,
  })
  // #246: tell the affiliate the money is on its way — once per payout.
  try {
    const already = await notificationExistsWithPayloadValue(
      env.DB, opts.userId, 'affiliate_payout_sent', 'payout_id', opts.payoutId,
    )
    if (!already) {
      await createNotification(env, opts.userId, 'affiliate_payout_sent', {
        payout_id: opts.payoutId, amount_cents: opts.amountCents,
      })
    }
  } catch { /* a notice must never wedge a payout */ }
  for (const row of opts.rows) {
    await insertLedgerEvent(env.DB, {
      action: 'commission_paid',
      representativeId: opts.userId,
      commissionId: row.id,
      payoutId: opts.payoutId,
      amountCents: cents(row.amount_cents),
      idempotencyKey: ledgerKeyCommissionPaid(row.id),
      detail: `payout=${opts.payoutId}`,
    })
  }
  return {
    ok: true,
    amount_cents: opts.amountCents,
    commission_count: opts.rows.length,
    payout_status: 'paid',
  }
}

function processingRows(rows: Array<{ id: string; amount_cents: number; status?: string }>) {
  return rows.filter((row) => !row.status || row.status === 'processing')
}

/** #243: the destination a payout may pay — the account it started
 *  with once stamped, otherwise the account the caller offers now. */
export function payoutDestinationFor(
  payout: { destination_account_id?: string | null },
  currentAccountId: string,
): string {
  const frozen = String(payout.destination_account_id || '').trim()
  return frozen || currentAccountId
}

async function sendClaimedPayout(
  env: Env,
  opts: { userId: string; destinationAccountId: string; payoutId: string; rows: Array<{ id: string; amount_cents: number; status?: string }> },
): Promise<AffiliateWithdrawResult> {
  const payout = await getRepresentativePayout(env.DB, opts.payoutId, opts.userId)
  if (!payout || payout.status !== 'processing') {
    return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeFailed }
  }
  // #243: freeze the destination. The first send stamps the payout
  // with the account it starts with; every later send of this payout
  // (resume, retry) pays that same account, never whatever account
  // happens to be current by then.
  const destinationAccountId = payoutDestinationFor(payout, opts.destinationAccountId)
  if (!String(payout.destination_account_id || '').trim()) {
    await stampPayoutDestinationIfUnset(env.DB, opts.payoutId, opts.userId, destinationAccountId)
  }
  const rows = processingRows(await listCommissionsForPayout(env.DB, opts.userId, opts.payoutId))
  const frozenAmount = cents(payout.amount_cents)
  const rowSum = commissionSum(rows)
  // Once amount_cents is persisted (Transfer path has started), it is immutable.
  // Never recompute the Stripe amount from newly available balance.
  const amountCents = frozenAmount > 0 ? frozenAmount : rowSum
  const transferStarted = payoutTransferAttempted(payout)
  if (amountCents <= 0 || rows.length === 0) {
    if (transferStarted) {
      return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeFailed }
    }
    await failPayoutAndRestore(env, { userId: opts.userId, payoutId: opts.payoutId, reason: 'empty_claim' })
    return { ok: false, status: 400, error: AFFILIATE_WITHDRAW_USER_ERRORS.noBalance }
  }

  // One write: submitted_at is stored only if no linked commission is already reversed.
  // A refund that committed first makes this change zero rows, so Stripe is not called.
  const started = await beginPayoutTransfer(
    env.DB,
    opts.payoutId,
    opts.userId,
    nowIso(),
    frozenAmount <= 0 ? { amount_cents: amountCents, commission_count: rows.length } : undefined,
  )
  if (!started) {
    const latest = await getRepresentativePayout(env.DB, opts.payoutId, opts.userId)
    if (latest?.status === 'processing' && !String(latest.stripe_transfer_id || '').trim()) {
      await failPayoutAndRestore(env, { userId: opts.userId, payoutId: opts.payoutId, reason: 'refunded_before_transfer' })
      return { ok: false, status: 400, error: AFFILIATE_WITHDRAW_USER_ERRORS.noBalance }
    }
    return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeFailed }
  }
  const stillProcessing = processingRows(await listCommissionsForPayout(env.DB, opts.userId, opts.payoutId))
  const stillSum = commissionSum(stillProcessing)
  if ((stillSum !== amountCents || !stillProcessing.length) && !payout.stripe_transfer_id) {
    await failPayoutAndRestore(env, { userId: opts.userId, payoutId: opts.payoutId, reason: 'refunded_before_transfer' })
    return { ok: false, status: 400, error: AFFILIATE_WITHDRAW_USER_ERRORS.noBalance }
  }
  const payableRows = stillProcessing.length ? stillProcessing : rows

  const transfer = await transferAffiliateAvailableBalance(env, {
    destinationAccountId,
    amountCents,
    payoutId: opts.payoutId,
    representativeId: opts.userId,
  })
  if (!transfer.ok) {
    if (transfer.outcome === 'declined') {
      await failPayoutAndRestore(env, {
        userId: opts.userId,
        payoutId: opts.payoutId,
        reason: 'stripe_declined',
      })
    }
    return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeFailed }
  }

  if (!transfer.confirmed) {
    await markPayoutSubmitted(env, {
      userId: opts.userId,
      payoutId: opts.payoutId,
      amountCents,
      transferId: transfer.transferId,
      rowCount: payableRows.length,
    })
    return {
      ok: true,
      amount_cents: amountCents,
      commission_count: payableRows.length,
      payout_status: 'processing',
    }
  }

  return finishPaid(env, {
    userId: opts.userId,
    payoutId: opts.payoutId,
    amountCents,
    transferId: transfer.transferId,
    rows: payableRows,
  })
}

/**
 * Stripe transfer.created / transfer.updated / transfer.reversed for Phase 3 withdrawals.
 * Ignores unrelated Transfers (membership, legacy per-invoice commission transfers).
 */
export async function syncAffiliatePayoutFromTransfer(
  env: Env,
  transferObj: any,
): Promise<{ handled: boolean }> {
  const meta = transferObj?.metadata && typeof transferObj.metadata === 'object'
    ? transferObj.metadata as Record<string, unknown>
    : {}
  if (String(meta.kind || '') !== 'affiliate_available_withdrawal') return { handled: false }

  const transferId = String(transferObj?.id || '')
  const payoutId = String(meta.payout_id || '')
  const representativeId = String(meta.representative_id || '')
  if (!transferId || !payoutId || !representativeId) return { handled: false }

  const payout = await getRepresentativePayout(env.DB, payoutId, representativeId)
    || await getRepresentativePayoutByTransferId(env.DB, transferId)
  if (!payout || payout.representative_id !== representativeId) return { handled: false }

  const status = String(transferObj?.status || '').toLowerCase()
  const reversed = transferObj?.reversed === true || status === 'failed' || status === 'canceled' || status === 'cancelled'
  // p453 (audit 243): the reversal check must run BEFORE the paid
  // early-return — a transfer reversed after it was marked paid used
  // to be ignored, leaving the books saying "paid" for money that came
  // back. Record the reversal: payout failed with the reason, its
  // commissions reversed, and a ledger event for the audit trail.
  if (reversed && payout.status === 'paid') {
    const rows = await listCommissionsForPayout(env.DB, payout.representative_id, payout.id)
    for (const row of rows) {
      if (row.status === 'paid') {
        await env.DB.prepare("UPDATE representative_commissions SET status = 'reversed' WHERE id = ?")
          .bind(row.id).run().catch(() => {})
      }
    }
    await updateRepresentativePayout(env.DB, payout.id, payout.representative_id, {
      status: 'failed',
      failure_reason: 'stripe_transfer_reversed_after_paid',
    }, 'paid')
    await insertLedgerEvent(env.DB, {
      action: 'payout_reversed_after_paid',
      representativeId: payout.representative_id,
      payoutId: payout.id,
      amountCents: cents(payout.amount_cents),
      idempotencyKey: `payout-reversed:${transferId}:${payout.id}`,
      detail: `transfer=${transferId} reversed after paid`,
    }).catch(() => false)
    return { handled: true }
  }
  if (payout.status === 'paid') return { handled: true }

  if (reversed) {
    if (payout.status === 'processing') {
      await failPayoutAndRestore(env, {
        userId: payout.representative_id,
        payoutId: payout.id,
        reason: 'stripe_transfer_failed',
      })
    }
    return { handled: true }
  }

  const rows = processingRows(await listCommissionsForPayout(env.DB, payout.representative_id, payout.id))
  const persistedAmount = cents(payout.amount_cents)
  const amountCents = persistedAmount > 0 ? persistedAmount : commissionSum(rows)
  if (amountCents <= 0 || !rows.length) {
    // A persisted amount or transfer id means Stripe may already have the Transfer.
    // Never unlock that payout for a new withdrawal.
    if (payout.status === 'processing' && persistedAmount <= 0 && !payout.stripe_transfer_id) {
      await failPayoutAndRestore(env, {
        userId: payout.representative_id,
        payoutId: payout.id,
        reason: 'empty_claim',
      })
    }
    return { handled: true }
  }

  if (status === 'pending') {
    await markPayoutSubmitted(env, {
      userId: payout.representative_id,
      payoutId: payout.id,
      amountCents,
      transferId,
      rowCount: rows.length,
    })
    return { handled: true }
  }

  await finishPaid(env, {
    userId: payout.representative_id,
    payoutId: payout.id,
    amountCents,
    transferId,
    rows,
  })
  return { handled: true }
}

/** Withdraw every AVAILABLE commission for the session affiliate. Ignores client amounts. */
export async function withdrawAffiliateAvailable(
  env: Env,
  opts: { userId: string; clientBody?: unknown },
): Promise<AffiliateWithdrawResult> {
  sessionConnectIdentity(opts.userId, opts.clientBody)
  let rep = await getRepresentativeByUserId(env.DB, opts.userId)
  if (!rep) return { ok: false, status: 404, error: AFFILIATE_WITHDRAW_USER_ERRORS.missingProfile }
  if (rep.status !== 'active' || Number(rep.payouts_enabled ?? 1) === 0) {
    return { ok: false, status: 403, error: AFFILIATE_WITHDRAW_USER_ERRORS.disabled }
  }

  try { await releaseDueCommissions(env, opts.userId) } catch { /* totals still honor release_at */ }

  const connect = await refreshAffiliateConnectStatus(env, opts.userId)
  if (!connect.ok) {
    return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeUnavailable }
  }
  rep = await getRepresentativeByUserId(env.DB, opts.userId) || rep
  const payoutAccount = connect.payout_account
  if (payoutAccount.status === 'not_started' || !hasRealConnectAccount(rep.stripe_connect_account_id)) {
    return { ok: false, status: 409, error: AFFILIATE_WITHDRAW_USER_ERRORS.notConnected }
  }
  if (payoutAccount.status !== 'connected' || !payoutAccount.stripe_connected) {
    return { ok: false, status: 409, error: AFFILIATE_WITHDRAW_USER_ERRORS.incomplete }
  }
  if (!isLive(env)) {
    return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeUnavailable }
  }

  const destination = String(rep.stripe_connect_account_id)
  const inspect = await inspectConnectPayoutAccount(env, destination)
  if (!inspect.fetched) {
    return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeUnavailable }
  }
  if (!inspect.onboarded) {
    return { ok: false, status: 409, error: AFFILIATE_WITHDRAW_USER_ERRORS.incomplete }
  }

  const existing = await getProcessingPayoutForRepresentative(env.DB, opts.userId)
  if (existing) {
    // Resume must never attach newly available commissions. The claimed set and
    // amount are frozen once this payout entered (or is about to enter) Stripe.
    const locked = processingRows(await listCommissionsForPayout(env.DB, opts.userId, existing.id))
    const frozenAmount = cents(existing.amount_cents)
    // amount_cents is frozen before the Stripe call; stripe_transfer_id is set
    // only after a Transfer id is returned. Either means do not unlock or grow this payout.
    const transferAttempted = frozenAmount > 0 || !!existing.stripe_transfer_id
    if (transferAttempted) {
      if (!locked.length) {
        if (!existing.stripe_transfer_id) {
          await failPayoutAndRestore(env, {
            userId: opts.userId,
            payoutId: existing.id,
            reason: 'refunded_before_transfer',
          })
          return { ok: false, status: 400, error: AFFILIATE_WITHDRAW_USER_ERRORS.noBalance }
        }
        return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeFailed }
      }
      try {
        await insertPayoutItems(env.DB, existing.id, locked.map((row) => ({
          id: row.id,
          amount_cents: cents(row.amount_cents),
        })))
      } catch { /* unique commission_id — already itemized */ }
      return sendClaimedPayout(env, {
        userId: opts.userId,
        destinationAccountId: destination,
        payoutId: existing.id,
        rows: locked,
      })
    }

    if (!locked.length) {
      // Unattempted empty payout: fail the row only. Do not restore (no claimed
      // commissions) so a concurrent claimer cannot be unlocked mid-flight.
      const latest = await getRepresentativePayout(env.DB, existing.id, opts.userId)
      const latestLocked = processingRows(await listCommissionsForPayout(env.DB, opts.userId, existing.id))
      if (latestLocked.length) {
        return sendClaimedPayout(env, {
          userId: opts.userId,
          destinationAccountId: destination,
          payoutId: existing.id,
          rows: latestLocked,
        })
      }
      if (cents(latest?.amount_cents) > 0 || latest?.stripe_transfer_id) {
        return { ok: false, status: 503, error: AFFILIATE_WITHDRAW_USER_ERRORS.stripeFailed }
      }
      await updateRepresentativePayout(env.DB, existing.id, opts.userId, {
        status: 'failed',
        failure_reason: 'empty_processing',
      }, 'processing')
    } else {
      try {
        await insertPayoutItems(env.DB, existing.id, locked.map((row) => ({
          id: row.id,
          amount_cents: cents(row.amount_cents),
        })))
      } catch { /* unique commission_id — already itemized */ }
      return sendClaimedPayout(env, {
        userId: opts.userId,
        destinationAccountId: destination,
        payoutId: existing.id,
        rows: locked,
      })
    }
  }

  const totals = await representativeCommissionTotals(env.DB, opts.userId)
  if (serverWithdrawalCents(totals.available_cents, opts.clientBody) <= 0) {
    return { ok: false, status: 400, error: AFFILIATE_WITHDRAW_USER_ERRORS.noBalance }
  }
  // Locked terms: no withdrawal under $15 available. (Resuming an in-flight
  // payout above never reaches this gate — its amount was already claimed.)
  if (serverWithdrawalCents(totals.available_cents, opts.clientBody) < AFFILIATE_MIN_WITHDRAW_CENTS) {
    return { ok: false, status: 400, error: AFFILIATE_WITHDRAW_USER_ERRORS.belowMinimum }
  }

  const payoutId = await insertManualPayout(env.DB, {
    representativeId: opts.userId,
    amountCents: 0,
    commissionCount: 0,
  })
  const claimed = await claimAvailableCommissionsForPayout(env.DB, opts.userId, payoutId)
  const claimedAmount = commissionSum(claimed)
  if (claimedAmount > 0) {
    await updateRepresentativePayout(env.DB, payoutId, opts.userId, {
      amount_cents: claimedAmount,
      commission_count: claimed.length,
    }, 'processing')
  }
  try {
    await insertPayoutItems(env.DB, payoutId, claimed.map((row) => ({
      id: row.id,
      amount_cents: cents(row.amount_cents),
    })))
  } catch {
    /* items may already exist on a rare retry of the same payout id */
  }

  return sendClaimedPayout(env, {
    userId: opts.userId,
    destinationAccountId: destination,
    payoutId,
    rows: claimed,
  })
}

/**
 * Monthly automatic payout (locked terms): run by the worker cron on the 1st.
 * Every affiliate with at least the $15 minimum AVAILABLE gets a payout through
 * the exact same withdraw path as a manual tap — Connect checks, claim locking,
 * and transfer idempotency all apply. One affiliate's failure never stops the
 * rest; ineligible affiliates are simply skipped by the withdraw result.
 */
export async function runMonthlyAffiliatePayouts(env: Env): Promise<number> {
  const due = await listRepresentativesDueAutoPayout(env.DB, AFFILIATE_MIN_WITHDRAW_CENTS)
  // #256: the read is bounded; say so loudly when a pass is full, so a
  // month with more payable representatives than two passes cover is seen.
  if (due.length >= AUTO_PAYOUT_LIMIT) {
    console.warn('[affiliate] auto-payout pass is full; the rest wait for the next pass', due.length)
  }
  let started = 0
  for (const row of due) {
    try {
      const r = await withdrawAffiliateAvailable(env, { userId: row.user_id })
      if (r.ok) started++
      else console.warn('[affiliate] auto-payout skipped', row.user_id, r.status, r.error)
    } catch (err) {
      console.error('[affiliate] auto-payout failed', row.user_id, err)
    }
  }
  return started
}
