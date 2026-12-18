// Soft-deprecated: Connect job payouts / escrow release are retired.
// Stripe is subscriptions only. Pros collect via payment links in Messages.
// Stubs remain so cron/webhooks that still import these do not break.

import type { Env } from '../types'

/** @deprecated No-op — platform never holds or releases job funds. */
export async function captureBookingPayout(
  _env: Env, _db: D1Database, _bookingId: string,
): Promise<void> {
  /* job escrow retired */
}

/** @deprecated No-op — returns 0. */
export async function retryPendingPayouts(
  _env: Env, _db: D1Database,
): Promise<number> {
  return 0
}
