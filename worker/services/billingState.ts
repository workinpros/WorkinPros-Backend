// One reading of a membership row for every billing door (Dec 16).
// An active row whose paid period has ended is NOT entitled, however it
// got that way (a missed Apple lapse notice included), and a live
// Apple/Google membership is managed in that store, never through Stripe.

export type BillingRow = {
  status?: string | null
  source?: string | null
  current_period_end?: string | null
} | null | undefined

export function subscriptionEntitled(sub: BillingRow, now = new Date().toISOString()): boolean {
  if (!sub || (sub.status !== 'active' && sub.status !== 'trialing')) return false
  if (!sub.current_period_end) return true // legacy rows carry no end date
  // p453 (audit 247): a BROKEN end date (present but unparseable) must
  // not read as "ends never" — a garbage string compared
  // lexicographically could entitle the row forever.
  if (Number.isNaN(Date.parse(sub.current_period_end))) return false
  return sub.current_period_end > now
}

/** Display status: an expired active/trialing row reads as canceled. */
export function effectiveSubscriptionStatus(sub: BillingRow, now = new Date().toISOString()): string | null {
  if (!sub?.status) return null
  if ((sub.status === 'active' || sub.status === 'trialing') && !subscriptionEntitled(sub, now)) return 'canceled'
  return sub.status
}

/** True while Apple/Google still owns the billing (including billing
 *  retry). An ended store row is free to subscribe on the web again. */
export function storeManagedSubscription(sub: BillingRow, now = new Date().toISOString()): boolean {
  if (!sub || (sub.source !== 'apple' && sub.source !== 'google')) return false
  return subscriptionEntitled(sub, now) || sub.status === 'past_due' || sub.status === 'unpaid'
}

export function storeManageMessage(sub: BillingRow): string {
  return sub?.source === 'google'
    ? 'This subscription is billed through Google Play. Manage or cancel it in Google Play subscriptions.'
    : 'This subscription is billed through Apple. Manage or cancel it in your Apple subscriptions.'
}

/**
 * Atomic per-user claim for Stripe creation (create-subscription,
 * Checkout, restart). Parallel requests cannot mint two subscriptions:
 * the loser is refused, and a claim left by a dead request expires.
 * Missing table (a schema that has not run migration 0104 yet) fails
 * open to the old behavior rather than taking billing down.
 */
export async function claimBillingOperation(
  db: D1Database, userId: string, kind: string,
): Promise<string | null> {
  const claim = crypto.randomUUID()
  const now = new Date().toISOString()
  const expires = new Date(Date.now() + 2 * 60_000).toISOString()
  try {
    await db.prepare('DELETE FROM billing_operation_claims WHERE user_id = ? AND expires_at <= ?')
      .bind(userId, now).run()
    await db.prepare(
      'INSERT INTO billing_operation_claims (user_id, claim, kind, expires_at) VALUES (?, ?, ?, ?)',
    ).bind(userId, claim, kind, expires).run()
    return claim
  } catch (e) {
    if (/no such table/i.test(e instanceof Error ? e.message : String(e))) return claim
    return null
  }
}

export async function releaseBillingOperation(db: D1Database, userId: string, claim: string): Promise<void> {
  try {
    await db.prepare('DELETE FROM billing_operation_claims WHERE user_id = ? AND claim = ?')
      .bind(userId, claim).run()
  } catch { /* expiry is the backstop */ }
}
