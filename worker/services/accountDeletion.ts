// Real account deletion (Dec 16 2026 audit, P0-1). The old
// DELETE /auth/me only deactivated one portal and kept everything.
//
// One person can hold one portal row per role sharing an email
// (homeowner / pro / realtor / representative), so deletion erases the
// WHOLE person: every non-admin portal on that email, in one D1 batch.
// Admin is the one exception — an admin row is staff access, not a
// customer portal, it is never deleted here (and an admin caller is
// refused), so deleting a customer account can never lock the owner
// out of the admin console.
//
// What "deleted" means, table by table:
//  - Erased outright: profiles, photos/files (R2 + media rows),
//    sessions, login/reset/2FA tokens, push devices, pending signups,
//    signup codes, preferences, saved/preferred/blocked rows, public
//    links (Client Progress tokens deleted, invoice/estimate tokens
//    revoked), the realtor CRM (clients, deals, calendar, listings),
//    drafts, contact/waitlist/security rows, and analytics identifiers
//    (view/tap dedupe keys, events naming the person).
//  - Other people's records are NOT destroyed. Bookings, quotes,
//    bids, sent invoices/estimates and requests stay for the other
//    party, de-identified: the person reads "Deleted user", their
//    exact address / photos / contact fields are scrubbed, and
//    anything still active is cancelled or withdrawn so nobody is
//    left waiting on a deleted account.
//  - #81 (Gabriel's ruling, Dec 18 2026): the person's own words go
//    with the account — their chat messages are removed from the
//    other party's inbox, reports they filed are deleted, and
//    reviews ABOUT them are deleted. Reviews they WROTE stay: a Pro
//    never loses a review or rating because a customer deleted their
//    account (the tombstone renames the author to "Deleted user").
//    A photo delete that fails is queued (media_delete_retries) and
//    retried by the hourly job until the file is gone.
//  - Money records the business must keep (payment periods, billing
//    events, commissions, payouts, job/chat payments, claims) stay as
//    minimal detached ledger rows: amounts, dates, status and the
//    rail's own transaction ids (refunds/chargebacks still have to
//    land), with payloads, card fingerprints, bank details and contact
//    fields erased. The Apple original-transaction tie is kept on
//    purpose, so a deleted account's store subscription cannot be
//    claimed by somebody else (see appleSubscriptionBelongsToAnother);
//    a later store renewal is ledgered but never reactivates the
//    account (see applyPaidPeriod).
//  - The users rows themselves become tombstones (role, created date,
//    legal-acceptance stamps, deleted date, nothing else) because the
//    records above reference them by foreign key. Status stays
//    'deactivated' — that is the closed value the schema CHECK allows
//    and every login/session guard already refuses it. The email is
//    freed: the person can sign up again as a brand-new account.
//
// Billing first, before any data moves:
//  - A live Apple/Google subscription cannot be cancelled by the
//    backend. Without { acknowledge_subscription: true } the request
//    is refused 409 code 'subscription_active', naming the rail, so
//    the UI can tell the person plainly that deleting does not stop
//    the store charge. With the acknowledgement, deletion proceeds.
//  - A real Stripe subscription is cancelled immediately first. If
//    Stripe refuses, nothing is deleted and the caller gets a plain
//    502 — never a deleted account that keeps being charged.
//
// Sign in with Apple: this backend only ever verifies identity tokens;
// it holds no Apple refresh token and no client secret, so there is no
// token to revoke here. apple_sub is erased with the rest.
//
// Irreversible. Idempotent-ish: the session is gone, so the route
// cannot be called twice; a direct second call for an already-deleted
// row is a no-op success.

import type { Env } from '../types'
import { storeManagedSubscription } from './billingState'
import { cancelSubscriptionNow, deleteStripeCustomer, isLive } from './stripe'
import { representativeCommissionTotals } from '../db/queries'

export type DeleteAccountResult =
  | {
      ok: true
      already_deleted: boolean
      deleted_roles: string[]
      files_deleted: number
      files_failed: number
    }
  | {
      ok: false
      status: 403 | 404 | 409 | 502
      code: string
      error: string
      subscriptions?: Array<{
        role: string
        plan: string
        source: string
        current_period_end: string | null
      }>
    }

function isRealStripeSubId(id?: string | null): boolean {
  return !!id && !id.startsWith('sub_stub') && !id.startsWith('sub_demo')
}

function jsonKeys(raw: unknown, into: Set<string>): void {
  try {
    const arr = JSON.parse(String(raw || '[]'))
    if (Array.isArray(arr)) for (const k of arr) if (typeof k === 'string' && k) into.add(k)
  } catch { /* a malformed list holds no usable key */ }
}

/** Scrub one notification payload that names the deleted person.
 *  The other party keeps their notification; the name becomes
 *  "Deleted user" and contact/address/free-text fields go. */
export function scrubNotificationPayload(raw: string): string {
  let value: any
  try { value = JSON.parse(raw) } catch { return '{}' }
  const walk = (v: any): any => {
    if (Array.isArray(v)) return v.map(walk)
    if (!v || typeof v !== 'object') return v
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      if (k === 'name' || k.endsWith('_name')) out[k] = 'Deleted user'
      else if (/email|phone|contact|address|title|body|message|note|area/.test(k)) continue
      else out[k] = walk(x)
    }
    return out
  }
  return JSON.stringify(walk(value))
}

export async function deletePersonAccount(
  env: Env,
  callerId: string,
  opts: {
    acknowledgeSubscription?: boolean
    /** p453 (audit 244): the caller confirmed they know any available
     *  affiliate balance is given up by deleting. */
    acknowledgeAffiliateBalance?: boolean
    /** Test seam only; production cancels through Stripe when live. */
    cancelStripe?: (subscriptionId: string) => Promise<void>
    /** Test seam only; production deletes through Stripe when live. */
    deleteCustomer?: (customerId: string) => Promise<void>
  } = {},
): Promise<DeleteAccountResult> {
  const db = env.DB
  const caller = await db.prepare(
    'SELECT id, role, email, auth_provider, deleted_at FROM users WHERE id = ?',
  ).bind(callerId).first<any>()
  if (!caller) return { ok: false, status: 404, code: 'not_found', error: 'Account not found.' }
  if (caller.role === 'admin') {
    return {
      ok: false, status: 403, code: 'admin_account',
      error: 'Admin accounts cannot be deleted here.',
    }
  }
  if (caller.deleted_at && caller.auth_provider === 'deleted') {
    return { ok: true, already_deleted: true, deleted_roles: [caller.role], files_deleted: 0, files_failed: 0 }
  }

  const email = String(caller.email || '').toLowerCase()
  const { results: siblings } = await db.prepare(
    "SELECT id, role FROM users WHERE lower(email) = ? AND role != 'admin'",
  ).bind(email).all<{ id: string; role: string }>()
  const people = (siblings ?? []).length ? siblings! : [{ id: caller.id, role: caller.role }]
  const ids = people.map((p) => p.id)
  const I = ids.map(() => '?').join(', ')
  const now = new Date().toISOString()

  // ── Billing gate, before anything is touched ──────────────────────
  const { results: subs } = await db.prepare(
    `SELECT s.*, u.role AS user_role FROM subscriptions s
     JOIN users u ON u.id = s.user_id WHERE s.user_id IN (${I})`,
  ).bind(...ids).all<any>()
  const storeLive = (subs ?? []).filter((s: any) => storeManagedSubscription(s, now))
  if (storeLive.length && !opts.acknowledgeSubscription) {
    const source = storeLive[0].source === 'google' ? 'Google Play' : 'Apple'
    return {
      ok: false, status: 409, code: 'subscription_active',
      error: `Your subscription is billed through ${source}. Deleting your account does not cancel it — cancel it in your ${source} subscriptions first, or confirm you understand it will keep renewing.`,
      subscriptions: storeLive.map((s: any) => ({
        role: s.user_role, plan: s.plan, source: s.source,
        current_period_end: s.current_period_end ?? null,
      })),
    }
  }
  // p453 (audit 244): an affiliate balance must never be forfeited
  // silently. Available (withdrawable) money the person earned stops
  // the deletion with a plain warning until they acknowledge it —
  // the same pattern as the store-subscription warning above.
  if (!opts.acknowledgeAffiliateBalance) {
    try {
      let availableCents = 0
      for (const uid of ids) {
        const totals = await representativeCommissionTotals(db, uid)
        availableCents += Number((totals as any)?.available_cents ?? 0)
      }
      if (availableCents > 0) {
        return {
          ok: false, status: 409, code: 'affiliate_balance',
          error: `You have $${(availableCents / 100).toFixed(2)} in affiliate earnings available to withdraw. Deleting your account gives that money up — withdraw it first, or confirm you understand it will be lost.`,
        }
      }
    } catch { /* older schema without representatives: nothing to forfeit */ }
  }

  const cancelStripe = opts.cancelStripe
    ?? (isLive(env)
      ? (id: string) => cancelSubscriptionNow(env, id, `account-delete:${id}`)
      : null)
  if (cancelStripe) {
    // Every real Stripe pointer, including a leftover one on a store
    // row — a deleted account must never be charged again.
    const stripeIds = [...new Set((subs ?? [])
      .map((s: any) => s.stripe_subscription_id)
      .filter(isRealStripeSubId))]
    for (const id of stripeIds) {
      try {
        await cancelStripe(id)
      } catch (err: any) {
        console.error('[account-delete] stripe cancel failed', err?.message)
        return {
          ok: false, status: 502, code: 'stripe_cancel_failed',
          error: 'We could not cancel your Stripe subscription, so nothing was deleted. Try again, or contact support@workinpros.com.',
        }
      }
    }
  }
  // p453 (audit 244): delete the Stripe customer too — otherwise the
  // person's saved cards stay at Stripe forever after "deletion".
  // Best-effort: the subscriptions are already cancelled above, so a
  // failed customer delete can never charge them again; it is logged
  // for follow-up instead of blocking the deletion.
  const deleteCustomer = opts.deleteCustomer
    ?? (isLive(env) ? (id: string) => deleteStripeCustomer(env, id) : null)
  if (deleteCustomer) {
    const customerIds = [...new Set((subs ?? [])
      .map((s: any) => s.stripe_customer_id)
      .filter((v: any) => typeof v === 'string' && v && !v.startsWith('cus_stub')))]
    for (const id of customerIds) {
      try { await deleteCustomer(id) }
      catch (err: any) { console.error('[account-delete] stripe customer delete failed', err?.message) }
    }
  }

  // ── Every file key the person owns, gathered before the rows go ────
  const keys = new Set<string>()
  const collect = async (sql: string, params: unknown[], json = false) => {
    const { results } = await db.prepare(sql).bind(...params).all<any>()
    for (const r of results ?? []) {
      for (const v of Object.values(r)) {
        if (json) jsonKeys(v, keys)
        else if (typeof v === 'string' && v) keys.add(v)
      }
    }
  }
  await collect(`SELECT avatar_key FROM users WHERE id IN (${I})`, ids)
  await collect(`SELECT key FROM media WHERE owner_id IN (${I})`, ids)
  await collect(`SELECT logo_key, banner_key FROM pro_profiles WHERE user_id IN (${I})`, ids)
  await collect(`SELECT key FROM profile_photos WHERE pro_id IN (${I})`, ids)
  await collect(`SELECT insurance_key, business_license_key FROM pro_verifications WHERE user_id IN (${I})`, ids)
  await collect(`SELECT other_keys FROM pro_verifications WHERE user_id IN (${I})`, ids, true)
  await collect(`SELECT photo_key, banner_key FROM realtor_profiles WHERE user_id IN (${I})`, ids)
  await collect(`SELECT key FROM realtor_photos WHERE realtor_id IN (${I})`, ids)
  await collect(`SELECT cover_key FROM realtor_listings WHERE realtor_id IN (${I})`, ids)
  await collect(
    `SELECT p.key FROM realtor_listing_photos p JOIN realtor_listings l ON l.id = p.listing_id
     WHERE l.realtor_id IN (${I})`, ids)
  await collect(`SELECT cover_key FROM transactions WHERE realtor_id IN (${I})`, ids)
  await collect(
    `SELECT p.key FROM transaction_photos p JOIN transactions t ON t.id = p.transaction_id
     WHERE t.realtor_id IN (${I})`, ids)
  await collect(`SELECT photo_keys FROM projects WHERE owner_id IN (${I})`, ids, true)
  await collect(`SELECT photo_keys FROM junk_it_requests WHERE owner_id IN (${I})`, ids, true)
  await collect(`SELECT photo_keys FROM quick_jobs WHERE owner_id IN (${I})`, ids, true)
  await collect(`SELECT attachment_key FROM messages WHERE sender_id IN (${I})`, ids)
  await collect(
    `SELECT avatar_key FROM pending_signups
     WHERE lower(email) = ? OR source_user_id IN (${I}) OR created_user_id IN (${I})`,
    [email, ...ids, ...ids])
  // A key whose media row belongs to somebody else is not ours to
  // delete, however it got referenced.
  const keyList = [...keys]
  for (let i = 0; i < keyList.length; i += 50) {
    const chunk = keyList.slice(i, i + 50)
    const { results } = await db.prepare(
      `SELECT key FROM media WHERE owner_id IS NOT NULL AND owner_id NOT IN (${I})
       AND key IN (${chunk.map(() => '?').join(', ')})`,
    ).bind(...ids, ...chunk).all<any>()
    for (const r of results ?? []) keys.delete(r.key)
  }

  // Notifications in OTHER people's inboxes that name this person.
  const notifScrub = new Map<string, string>()
  for (const needle of [...ids, email]) {
    const { results } = await db.prepare(
      `SELECT id, payload FROM notifications
       WHERE user_id NOT IN (${I}) AND instr(lower(payload), ?) > 0`,
    ).bind(...ids, needle.toLowerCase()).all<any>()
    for (const r of results ?? []) notifScrub.set(r.id, scrubNotificationPayload(r.payload))
  }

  // ── One batch: the database side lands whole or not at all ─────────
  const stmts: Array<{ sql: string; params: unknown[] }> = []
  const S = (sql: string, ...params: unknown[]) => stmts.push({ sql, params })
  const txOf = `SELECT id FROM transactions WHERE realtor_id IN (${I})`
  const projOf = `SELECT id FROM projects WHERE owner_id IN (${I})`
  const junkOf = `SELECT id FROM junk_it_requests WHERE owner_id IN (${I})`

  for (const [id, payload] of notifScrub) {
    S('UPDATE notifications SET payload = ? WHERE id = ?', payload, id)
  }

  // Realtor CRM + Client Progress links (own data, and client details
  // the realtor typed in — none of it is another account's record).
  S(`DELETE FROM portal_view_dedupe WHERE token_hash IN
       (SELECT token_hash FROM portal_tokens WHERE transaction_id IN (${txOf}))`, ...ids)
  S(`DELETE FROM portal_tokens WHERE transaction_id IN (${txOf})`, ...ids)
  S(`DELETE FROM transaction_photos WHERE transaction_id IN (${txOf})`, ...ids)
  S(`DELETE FROM checklist_items WHERE transaction_id IN (${txOf})`, ...ids)
  S(`DELETE FROM deadlines WHERE transaction_id IN (${txOf})`, ...ids)
  S(`DELETE FROM inspection_items WHERE transaction_id IN (${txOf})`, ...ids)
  S(`UPDATE inspection_items SET converted_project_id = NULL WHERE converted_project_id IN (${projOf})`, ...ids)
  S(`DELETE FROM transactions WHERE realtor_id IN (${I})`, ...ids)
  S(`DELETE FROM clients WHERE realtor_id IN (${I})`, ...ids)
  S(`UPDATE realtor_consult_requests SET listing_id = NULL
     WHERE listing_id IN (SELECT id FROM realtor_listings WHERE realtor_id IN (${I}))`, ...ids)
  S(`DELETE FROM realtor_listing_photos
     WHERE listing_id IN (SELECT id FROM realtor_listings WHERE realtor_id IN (${I}))`, ...ids)
  S(`DELETE FROM realtor_listings WHERE realtor_id IN (${I})`, ...ids)
  S(`DELETE FROM realtor_event_email_reminders
     WHERE event_id IN (SELECT id FROM realtor_events WHERE realtor_id IN (${I}))`, ...ids)
  S(`DELETE FROM realtor_events WHERE realtor_id IN (${I})`, ...ids)
  S(`DELETE FROM realtor_leads WHERE realtor_id IN (${I}) OR user_id IN (${I})`, ...ids, ...ids)

  // Requests: pending ones close; the homeowner's own note goes with
  // the homeowner, an accepted request stays for the other party.
  S(`UPDATE realtor_consult_requests SET status = 'cancelled', updated_at = ?
     WHERE status = 'pending' AND (realtor_id IN (${I}) OR homeowner_id IN (${I}))`, now, ...ids, ...ids)
  S(`UPDATE realtor_consult_requests SET note = NULL WHERE homeowner_id IN (${I})`, ...ids)

  // Invoices/estimates: drafts go; sent ones stay for the other party
  // with the public link revoked and contact fields scrubbed.
  const draftOf = `SELECT id FROM documents WHERE pro_id IN (${I}) AND status = 'draft'`
  S(`UPDATE documents SET converted_to_id = NULL WHERE converted_to_id IN (${draftOf})`, ...ids)
  S(`UPDATE documents SET converted_from_id = NULL WHERE converted_from_id IN (${draftOf})`, ...ids)
  S(`DELETE FROM document_items WHERE document_id IN (${draftOf})`, ...ids)
  S(`DELETE FROM documents WHERE pro_id IN (${I}) AND status = 'draft'`, ...ids)
  S(`UPDATE documents SET public_token_hash = NULL, client_id = NULL, updated_at = ?
     WHERE pro_id IN (${I})`, now, ...ids)
  S(`UPDATE documents SET customer_name = NULL, customer_email = NULL, customer_phone = NULL
     WHERE pro_id IN (${I}) AND customer_user_id IS NULL`, ...ids)
  S(`UPDATE documents SET customer_name = 'Deleted user', customer_email = NULL,
       customer_phone = NULL, public_token_hash = NULL
     WHERE customer_user_id IN (${I})`, ...ids)
  S(`DELETE FROM document_counters WHERE pro_id IN (${I})`, ...ids)

  // Projects / Junk It / Quick Jobs: scrubbed and closed, never left
  // open with a street address on a deleted account. The other side's
  // quotes, bids and bookings keep their amounts and dates.
  S(`UPDATE quotes SET status = 'declined', updated_at = ?
     WHERE status = 'sent' AND project_id IN (${projOf})`, now, ...ids)
  S(`UPDATE quotes SET message = NULL, available_dates = '[]',
       status = CASE WHEN status = 'sent' THEN 'withdrawn' ELSE status END, updated_at = ?
     WHERE pro_id IN (${I})`, now, ...ids)
  S(`UPDATE projects SET title = 'Deleted project', description = '', address = NULL,
       lat = NULL, lng = NULL, photo_keys = '[]', questionnaire_json = '{}',
       ai_summary = NULL, timeline = NULL, on_behalf_of_client_id = NULL,
       status = CASE WHEN status IN ('open','quoted','booked','in_progress')
                     THEN 'cancelled' ELSE status END, updated_at = ?
     WHERE owner_id IN (${I})`, now, ...ids)
  S(`DELETE FROM project_fanout WHERE pro_id IN (${I}) OR project_id IN (${projOf})`, ...ids, ...ids)
  S(`DELETE FROM saved_leads WHERE pro_id IN (${I}) OR project_id IN (${projOf})`, ...ids, ...ids)
  S(`UPDATE junk_it_bids SET status = 'closed', updated_at = ?
     WHERE status = 'active' AND junk_it_id IN (${junkOf})`, now, ...ids)
  S(`UPDATE junk_it_bids SET note = '',
       status = CASE WHEN status = 'active' THEN 'closed' ELSE status END, updated_at = ?
     WHERE pro_id IN (${I})`, now, ...ids)
  S(`UPDATE junk_it_offers SET status = 'superseded', updated_at = ?
     WHERE status = 'pending' AND (from_user_id IN (${I}) OR junk_it_id IN (${junkOf}))`,
    now, ...ids, ...ids)
  S(`DELETE FROM junk_it_interests WHERE pro_id IN (${I}) OR junk_it_id IN (${junkOf})`, ...ids, ...ids)
  S(`DELETE FROM junk_it_fanout WHERE pro_id IN (${I}) OR request_id IN (${junkOf})`, ...ids, ...ids)
  S(`UPDATE junk_it_requests SET description = '', address = NULL, lat = NULL, lng = NULL,
       photo_keys = '[]', access = NULL, quantity = NULL, pickup_zip = NULL, urgency = NULL,
       status = CASE WHEN status IN ('active','accepted') THEN 'cancelled' ELSE status END,
       updated_at = ?
     WHERE owner_id IN (${I})`, now, ...ids)
  S(`UPDATE junk_it_requests SET status = 'cancelled', updated_at = ?
     WHERE status = 'accepted' AND pro_id IN (${I})`, now, ...ids)
  S(`UPDATE quick_job_bids SET status = 'declined'
     WHERE status = 'sent' AND quick_job_id IN (SELECT id FROM quick_jobs WHERE owner_id IN (${I}))`, ...ids)
  S(`UPDATE quick_job_bids SET note = NULL,
       status = CASE WHEN status = 'sent' THEN 'declined' ELSE status END
     WHERE pro_id IN (${I})`, ...ids)
  S(`UPDATE quick_jobs SET description = '', address = NULL, lat = NULL, lng = NULL,
       photo_keys = '[]', preferred_date = NULL,
       status = CASE WHEN status IN ('open','awarded') THEN 'cancelled' ELSE status END,
       updated_at = ?
     WHERE owner_id IN (${I})`, now, ...ids)
  S(`UPDATE bookings SET status = 'cancelled', cancel_reason = NULL, updated_at = ?
     WHERE status IN ('confirmed','in_progress')
       AND (homeowner_id IN (${I}) OR pro_id IN (${I}))`, now, ...ids, ...ids)
  S(`UPDATE appointment_proposals SET status = 'superseded'
     WHERE status = 'pending' AND (proposed_by IN (${I}) OR proposed_to IN (${I}))`, ...ids, ...ids)
  // #81: the person's own chat messages come out of the other
  // party's inbox entirely — their words go with the account. The
  // other party's messages stay untouched. (Their attachment files
  // are already in the R2 key set collected above.)
  S(`DELETE FROM messages WHERE sender_id IN (${I})`, ...ids)
  // #81 + Gabriel's protection rule: reviews ABOUT the deleted
  // person go with the account; reviews they wrote stay (see the
  // header). Same split for realtor reviews.
  S(`DELETE FROM reviews WHERE target_id IN (${I})`, ...ids)
  S(`DELETE FROM realtor_reviews WHERE realtor_id IN (${I})`, ...ids)
  // Reports the person filed are their own words — they go too.
  S(`DELETE FROM reports WHERE reporter_id IN (${I})`, ...ids)

  // Profiles and everything that only ever described this person.
  S(`DELETE FROM profile_photos WHERE pro_id IN (${I})`, ...ids)
  S(`DELETE FROM pro_verifications WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM pro_profiles WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM realtor_photos WHERE realtor_id IN (${I})`, ...ids)
  S(`DELETE FROM realtor_profiles WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM lead_preferences WHERE pro_id IN (${I})`, ...ids)
  S(`DELETE FROM junk_it_pro_preferences WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM pro_availability WHERE pro_id IN (${I})`, ...ids)
  S(`DELETE FROM realtor_availability WHERE realtor_id IN (${I})`, ...ids)
  S(`DELETE FROM payment_links WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM saved_pros WHERE homeowner_id IN (${I}) OR pro_id IN (${I})`, ...ids, ...ids)
  S(`DELETE FROM saved_realtors WHERE homeowner_id IN (${I}) OR realtor_id IN (${I})`, ...ids, ...ids)
  S(`DELETE FROM preferred_contractors WHERE realtor_id IN (${I}) OR pro_id IN (${I})`, ...ids, ...ids)
  S(`DELETE FROM blocked_users WHERE blocker_id IN (${I}) OR blocked_id IN (${I})`, ...ids, ...ids)
  S(`DELETE FROM notification_preferences WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM notifications WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM post_events WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM media WHERE owner_id IN (${I})`, ...ids)
  S(`UPDATE charities SET nominated_by = NULL WHERE nominated_by IN (${I})`, ...ids)
  S(`UPDATE services SET created_by = NULL WHERE created_by IN (${I})`, ...ids)

  // Insights / analytics identifiers: their counters, and their
  // viewer key in everybody else's dedupe rows.
  S(`DELETE FROM profile_views WHERE profile_user_id IN (${I})`, ...ids)
  S(`DELETE FROM profile_view_days WHERE profile_user_id IN (${I})`, ...ids)
  S(`DELETE FROM phone_tap_days WHERE profile_user_id IN (${I})`, ...ids)
  S(`DELETE FROM portal_view_days WHERE realtor_id IN (${I})`, ...ids)
  for (const id of ids) {
    S('DELETE FROM profile_view_dedupe WHERE profile_user_id = ? OR viewer_key = ?', id, `u:${id}`)
    S('DELETE FROM phone_tap_dedupe WHERE profile_user_id = ? OR viewer_key = ?', id, `u:${id}`)
    S('DELETE FROM portal_view_dedupe WHERE viewer_key = ?', `u:${id}`)
    S('DELETE FROM analytics_events WHERE instr(ifnull(path, \'\'), ?) > 0 OR instr(ifnull(props_json, \'\'), ?) > 0', id, id)
    S('DELETE FROM oauth_role_tickets WHERE instr(accounts_json, ?) > 0', `"${id}"`)
  }
  S('DELETE FROM analytics_events WHERE instr(lower(ifnull(props_json, \'\')), ?) > 0', email)

  // Affiliate: the portal closes and its bank/connect details go; the
  // commission/payout ledger stays, detached. Referral ties are cut
  // both ways so no future renewal can earn on a deleted person.
  S(`UPDATE representatives SET referral_code = 'deleted-' || user_id, status = 'disabled',
       stripe_connect_account_id = NULL, stripe_connect_onboarded_at = NULL,
       bank_holder_name = NULL, bank_account_type = NULL, bank_routing_last4 = NULL,
       bank_account_last4 = NULL, bank_ciphertext = NULL, bank_updated_at = NULL,
       payouts_enabled = 0, updated_at = ?
     WHERE user_id IN (${I})`, now, ...ids)
  S(`DELETE FROM connect_accounts WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM representative_referrals
     WHERE representative_id IN (${I}) OR referred_user_id IN (${I})`, ...ids, ...ids)
  S(`UPDATE users SET referred_by_representative_id = NULL
     WHERE referred_by_representative_id IN (${I})`, ...ids)
  S(`UPDATE representative_commissions SET failed_reason = NULL, canceled_reason = NULL
     WHERE representative_id IN (${I}) OR service_provider_id IN (${I})`, ...ids, ...ids)
  S(`UPDATE representative_payouts SET failure_reason = NULL WHERE representative_id IN (${I})`, ...ids)
  S(`UPDATE representative_ledger_events SET detail = NULL
     WHERE representative_id IN (${I}) OR actor_id IN (${I})`, ...ids, ...ids)
  // Retired referral-credit tables: codes and ties go, amounts stay.
  S(`UPDATE referral_credits SET referral_id = NULL
     WHERE referral_id IN (SELECT id FROM referrals
       WHERE realtor_id IN (${I}) OR referred_user_id IN (${I}))`, ...ids, ...ids)
  S(`DELETE FROM referrals WHERE realtor_id IN (${I}) OR referred_user_id IN (${I})`, ...ids, ...ids)
  S(`DELETE FROM referral_codes WHERE realtor_id IN (${I})`, ...ids)

  // Membership + money ledger, detached (see the header).
  S(`UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 0,
       stripe_customer_id = NULL, stripe_subscription_id = NULL, card_fingerprint = NULL,
       pending_plan = NULL, pending_plan_effective_at = NULL,
       external_id = CASE WHEN source IN ('apple','google') THEN external_id ELSE NULL END,
       updated_at = ?
     WHERE user_id IN (${I})`, now, ...ids)
  S(`DELETE FROM billing_operation_claims WHERE user_id IN (${I})`, ...ids)
  S(`UPDATE subscription_payment_periods SET card_fingerprint = NULL WHERE user_id IN (${I})`, ...ids)
  S(`UPDATE billing_events SET payload = NULL WHERE user_id IN (${I})`, ...ids)

  // Identity, sessions and every token that could sign back in.
  S(`DELETE FROM sessions WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM email_tokens WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM twofa_codes WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM push_devices WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM push_log WHERE user_id IN (${I})`, ...ids)
  S(`DELETE FROM temp_logins WHERE user_id IN (${I})`, ...ids)
  S('DELETE FROM signup_codes WHERE lower(email) = ?', email)
  S('DELETE FROM signup_code_claims WHERE lower(email) = ?', email)
  S(`DELETE FROM pending_signups WHERE lower(email) = ?
       OR source_user_id IN (${I}) OR created_user_id IN (${I})`, email, ...ids, ...ids)
  S('DELETE FROM waitlist_entries WHERE lower(email) = ?', email)
  S(`DELETE FROM contact_submissions WHERE user_id IN (${I}) OR lower(email) = ?`, ...ids, email)
  S(`DELETE FROM security_events WHERE user_id IN (${I}) OR lower(ifnull(email, '')) = ?`, ...ids, email)
  S('DELETE FROM rate_limit_buckets WHERE instr(lower(id), ?) > 0', email)

  // The tombstones.
  S(`UPDATE users SET
       email = 'deleted+' || id || '@accounts.invalid',
       password_hash = ?, password_salt = ?,
       full_name = 'Deleted user', phone = NULL, address = NULL,
       lat = NULL, lng = NULL, status = 'deactivated',
       email_verified_at = NULL, deleted_at = ?, updated_at = ?,
       auth_provider = 'deleted', avatar_key = NULL, twofa_enabled = 0,
       stripe_customer_id = NULL, apple_sub = NULL,
       referred_by_representative_id = NULL,
       pro_signup_payment_required = 0, authorized_attested_at = NULL
     WHERE id IN (${I})`,
    '0'.repeat(64), '0'.repeat(32), now, now, ...ids)

  await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...s.params)))

  // Files last: the account is already gone from the database, so
  // an R2 hiccup can never leave a live account stripped of its
  // photos. #81: a failed delete gets one immediate retry, then the
  // key is queued in media_delete_retries and the hourly job keeps
  // retrying until the file is actually gone.
  let filesDeleted = 0
  let filesFailed = 0
  for (const key of keys) {
    let gone = false
    for (let attempt = 0; attempt < 2 && !gone; attempt++) {
      try {
        await env.MEDIA.delete(key)
        gone = true
      } catch { /* one immediate retry, then the durable queue */ }
    }
    if (gone) {
      filesDeleted++
      continue
    }
    filesFailed++
    try {
      await db.prepare(
        `INSERT INTO media_delete_retries (key, attempts, next_try_at, created_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(key) DO UPDATE SET next_try_at = excluded.next_try_at`,
      ).bind(key, new Date(Date.now() + 3600_000).toISOString(), now).run()
    } catch (err: any) {
      console.error('[account-delete] R2 delete failed and queue insert failed', key, err?.message)
    }
  }

  return {
    ok: true, already_deleted: false,
    deleted_roles: people.map((p) => p.role),
    files_deleted: filesDeleted, files_failed: filesFailed,
  }
}
