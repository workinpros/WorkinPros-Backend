// Dec 17, 2026: the customer's full billing history, read-only.
//
// /billing/summary keeps its shape for older app builds: the newest raw
// billing_events rows, filtered afterwards, stripped to three fields.
// That can never be the full history, name the rail that took a payment,
// or carry a receipt, so the website (and any later app build) reads
// history here instead: customer financial rows only, filtered in SQL
// before paging, newest first, a bounded page at a time.
//
// Nothing here writes. The one outside call is a Stripe GET of an
// invoice this caller's own history row already names, and only a paid
// invoice yields a receipt link.

import type { Env } from '../types'
import { fetchWithTimeout } from './fetchTimeout'
import { isLive, PLANS } from './stripe'

export const BILLING_HISTORY_DEFAULT_LIMIT = 8
/** A page never fans out into more receipt lookups than this. */
export const BILLING_HISTORY_MAX_LIMIT = 20

// The same customer rule as isCustomerFinancialEvent in routes/billing
// and the app's billingDisplay: paid invoices, verified store
// purchases/renewals, failed payments, and refunds. instr() rather than
// LIKE so 'refund' stays case-sensitive exactly as the JS rule is.
// Sandbox store payments are never recorded as history at all
// (applyPaidPeriod), and stub/audit/plan-change rows match nothing here.
const CUSTOMER_HISTORY_WHERE = `user_id = ? AND (
  type IN ('invoice.paid', 'invoice.payment_succeeded', 'invoice.payment_failed', 'subscription.active')
  OR instr(type, 'refund') > 0
)`

type BillingEventRow = {
  type: string
  amount_cents: number | null
  created_at: string
  stripe_event_id: string | null
  payload: string | null
}

/** #235: the plan stamped on the row when the money moved, or null
 *  for rows recorded before stamping existed (clients fall back to
 *  the current plan label for those, as they always have). */
export function billingEventPlan(row: Pick<BillingEventRow, 'payload'>): string | null {
  if (!row.payload) return null
  try {
    const plan = (JSON.parse(row.payload) as any)?.plan
    return typeof plan === 'string' && plan in PLANS ? plan : null
  } catch {
    return null
  }
}

export function billingHistoryPageParams(
  limitRaw: unknown,
  offsetRaw: unknown,
): { limit: number; offset: number } {
  const limit = Number(limitRaw)
  const offset = Number(offsetRaw)
  return {
    limit: Number.isFinite(limit) && limit > 0
      ? Math.min(BILLING_HISTORY_MAX_LIMIT, Math.floor(limit))
      : BILLING_HISTORY_DEFAULT_LIMIT,
    offset: Number.isFinite(offset) && offset > 0 ? Math.min(1_000_000, Math.floor(offset)) : 0,
  }
}

/**
 * Which rail took this payment, from the row itself. History rows are
 * keyed history:<rail>:<payment> in the unique stripe_event_id column;
 * that key is read here and never sent to the customer. Older invoice or
 * charge rows are Stripe by type. An unkeyed store activation could be
 * Apple or Google, so it stays unlabelled instead of guessing from the
 * subscription the person happens to hold today.
 */
export function billingEventSource(
  row: Pick<BillingEventRow, 'type' | 'stripe_event_id'>,
): 'stripe' | 'apple' | 'google' | null {
  const keyed = String(row.stripe_event_id || '').match(/^history:(stripe|apple|google):/)
  if (keyed) return keyed[1] as 'stripe' | 'apple' | 'google'
  const type = String(row.type || '')
  if (type.startsWith('invoice.') || type.startsWith('charge.')) return 'stripe'
  return null
}

/** The Stripe invoice a paid row names, or null. A failed invoice's URL
 *  is a pay page, not a receipt, so failed rows never resolve one. */
export function stripeInvoiceIdForReceipt(
  row: Pick<BillingEventRow, 'type' | 'stripe_event_id'>,
): string | null {
  if (row.type !== 'invoice.paid' && row.type !== 'invoice.payment_succeeded') return null
  const match = String(row.stripe_event_id || '').match(/^history:stripe:(in_[A-Za-z0-9]+)$/)
  return match ? match[1] : null
}

function httpsUrl(value: unknown): string | null {
  const raw = String(value || '').trim()
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

/**
 * The provider receipt for one paid invoice, straight from Stripe.
 * Customer history rows store no URL, so this is the only honest source:
 * nothing is built or guessed. Any failure (no live Stripe, a timeout,
 * an invoice that is not paid) returns null and the row simply shows no
 * receipt link.
 */
export async function stripeInvoiceReceipt(
  env: Env,
  invoiceId: string,
): Promise<{ hosted_invoice_url: string | null; invoice_pdf: string | null; paid_at: string | null } | null> {
  if (!isLive(env) || !/^in_[A-Za-z0-9]+$/.test(invoiceId)) return null
  try {
    const res = await fetchWithTimeout(
      'https://api.stripe.com/v1/invoices/' + invoiceId,
      { headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY } },
      5_000,
    )
    if (!res.ok) return null
    const invoice = await res.json().catch(() => null) as any
    if (!invoice || invoice.id !== invoiceId || invoice.status !== 'paid') return null
    const hosted = httpsUrl(invoice.hosted_invoice_url)
    const pdf = httpsUrl(invoice.invoice_pdf)
    // #235: the date the money actually moved, not the date our row
    // was recorded — Stripe keeps it on the invoice itself.
    const paidTs = Number(invoice.status_transitions?.paid_at)
    const paid_at = Number.isFinite(paidTs) && paidTs > 0 ? new Date(paidTs * 1000).toISOString() : null
    if (!hosted && !pdf && !paid_at) return null
    return { hosted_invoice_url: hosted, invoice_pdf: pdf, paid_at }
  } catch {
    return null
  }
}

/** One page of the caller's own customer history, newest first. */
export async function customerBillingHistoryPage(
  env: Env,
  userId: string,
  limit: number,
  offset: number,
) {
  const counted = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM billing_events WHERE ' + CUSTOMER_HISTORY_WHERE,
  ).bind(userId).first<{ n: number }>()
  const total = Number(counted?.n ?? 0)
  const { results } = await env.DB.prepare(
    'SELECT type, amount_cents, created_at, stripe_event_id, payload FROM billing_events WHERE '
    + CUSTOMER_HISTORY_WHERE
    + ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
  ).bind(userId, limit, offset).all<BillingEventRow>()
  const rows = results ?? []
  const history = await Promise.all(rows.map(async (row) => {
    const invoiceId = stripeInvoiceIdForReceipt(row)
    const receipt = invoiceId ? await stripeInvoiceReceipt(env, invoiceId) : null
    // Customer fields only: no row id, no event key, no raw payload —
    // the plan parsed out of it (#235) is a customer field.
    return {
      type: row.type,
      amount_cents: row.amount_cents,
      created_at: row.created_at,
      plan: billingEventPlan(row),
      source: billingEventSource(row),
      ...(receipt ?? {}),
    }
  }))
  const nextOffset = offset + rows.length < total ? offset + rows.length : null
  return {
    history,
    total,
    limit,
    offset,
    next_offset: nextOffset,
    has_more: nextOffset !== null,
  }
}
