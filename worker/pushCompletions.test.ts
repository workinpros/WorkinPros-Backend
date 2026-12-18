// p192 — push-notification completions: review_received,
// affiliate_commission_earned / affiliate_commission_available, and
// payment_failed run through the one createNotification funnel (text +
// Settings gating), the cron review release reports what it released so
// recipients can be notified, and deadline pushes carry the deal id.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { channelsFor, pushDeepLinkData, summaryFor, titleFor } from './services/notify'
import { releaseDueReviews } from './db/queries'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(join(here, rel), 'utf8')

test('new types have push title and body text', () => {
  assert.equal(titleFor('review_received'), 'New review')
  assert.equal(summaryFor('review_received', {}), 'You received a new review for a recent job.')
  assert.equal(summaryFor('review_received', { reviewer_name: 'Jane Doe' }), 'Jane Doe left you a review.')

  assert.equal(titleFor('payment_failed'), 'Payment failed')
  assert.match(summaryFor('payment_failed', {}), /Billing/)

  assert.equal(titleFor('affiliate_commission_earned'), 'Commission earned')
  assert.equal(
    summaryFor('affiliate_commission_earned', { amount_cents: 300 }),
    'You earned a $3 affiliate commission. It becomes available to withdraw after the 30-day hold.',
  )
  assert.equal(titleFor('affiliate_commission_available'), 'Commissions available')
  assert.equal(
    summaryFor('affiliate_commission_available', { amount_cents: 1050 }),
    '$10.50 in affiliate commissions is now available to withdraw.',
  )
})

test('review_received is gated by the Reviews settings group', () => {
  assert.deepEqual(channelsFor(null, 'review_received'), { email: true, browser: true, in_app: true })
  assert.deepEqual(
    channelsFor({ _settings: { toggles: { t_review_notifications: false } } }, 'review_received'),
    { email: false, browser: false, in_app: false },
  )
  const matrixOff = channelsFor({ review_request: { in_app: false } }, 'review_received')
  assert.equal(matrixOff.in_app, false)
  assert.equal(matrixOff.browser, false)
  assert.equal(matrixOff.email, true)
})

test('affiliate commissions are gated by the Payments settings group; payment_failed is not', () => {
  for (const type of ['affiliate_commission_earned', 'affiliate_commission_available']) {
    assert.deepEqual(channelsFor(null, type), { email: true, browser: true, in_app: true })
    assert.deepEqual(
      channelsFor({ _settings: { toggles: { t_payout_notifications: false } } }, type),
      { email: false, browser: false, in_app: false },
    )
    const emailOff = channelsFor({ payout_captured: { email: false } }, type)
    assert.equal(emailOff.email, false)
    assert.equal(emailOff.in_app, true)
  }
  // p453 (audit 168): a failed subscription payment is an alarm, not a
  // payout notice — no settings toggle or per-group preference may
  // silence it.
  assert.deepEqual(channelsFor(null, 'payment_failed'), { email: true, browser: true, in_app: true })
  assert.deepEqual(
    channelsFor({ _settings: { toggles: { t_payout_notifications: false } } }, 'payment_failed'),
    { email: true, browser: true, in_app: true },
  )
  const inAppOff = channelsFor({ payout_captured: { in_app: false } }, 'payment_failed')
  assert.equal(inAppOff.in_app, true)
  assert.equal(inAppOff.browser, true)
})

function mockDb(reviewRows: any[]) {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            async all() {
              if (sql.includes('FROM reviews r')) return { results: reviewRows }
              return { results: [] }
            },
            async first() { return null },
            async run() { return { meta: { changes: 1 } } },
          }
        },
      }
    },
  } as any
}

test('releaseDueReviews returns the reviews it released, with recipients', async () => {
  const rows = [
    { id: 'rev1', booking_id: 'b1', pro_id: 'pro1', target_id: 'pro1', author_id: 'hw1', rating: 5, author_name: 'Jane Doe' },
    { id: 'rev2', booking_id: 'b1', pro_id: 'pro1', target_id: 'hw1', author_id: 'pro1', rating: 4, author_name: 'Pat Pro' },
    { id: 'rev3', booking_id: 'b2', pro_id: 'pro2', target_id: 'pro2', author_id: 'hw2', rating: 3, author_name: null },
  ]
  const released = await releaseDueReviews(mockDb(rows))
  assert.equal(released.length, 3)
  assert.equal(released[0].target_id, 'pro1')
  assert.equal(released[0].author_name, 'Jane Doe')
  assert.equal(released[2].booking_id, 'b2')
  assert.deepEqual(await releaseDueReviews(mockDb([])), [])
})

test('cron review release notifies each released review recipient', () => {
  const src = read('index.ts')
  const start = src.indexOf("job('reviews'")
  assert.ok(start > 0)
  const block = src.slice(start, src.indexOf("job('affiliate-hold-release'", start))
  assert.match(block, /releaseDueReviews/)
  assert.match(block, /review_received/)
  assert.match(block, /r\.target_id/)
})

test('push payload carries transaction and consult ids for tap routing', () => {
  // p242: the inline copies became pushDeepLinkData — prove the ids, not
  // the source spelling.
  assert.deepEqual(
    pushDeepLinkData('deadline_reminder', { transaction_id: 'tx-1', label: 'Closing' }),
    { type: 'deadline_reminder', transaction_id: 'tx-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('realtor_consult_reminder', { consult_id: 'c-1', realtor_id: 'r-1' }),
    { type: 'realtor_consult_reminder', consult_id: 'c-1', realtor_id: 'r-1' },
  )
})

test('stripe payment_failed notifies the owner once per invoice', () => {
  const src = read('routes/billing.ts')
  const start = src.indexOf("event.type === 'invoice.payment_failed'")
  assert.ok(start > 0)
  const block = src.slice(start, src.indexOf("event.type === 'invoice.paid'", start))
  assert.match(block, /getSubscriptionByStripeId/)
  assert.match(block, /notificationExistsWithPayloadValue/)
  assert.match(block, /createNotification\(c\.env, sub\.user_id, 'payment_failed'/)
})

test('apple DID_FAIL_TO_RENEW notifies the owner with the same dedupe', () => {
  const src = read('services/appleNotifications.ts')
  const start = src.indexOf("case 'DID_FAIL_TO_RENEW'")
  assert.ok(start > 0)
  const block = src.slice(start, src.indexOf("case 'GRACE_PERIOD_EXPIRED'", start))
  assert.match(block, /getSubscriptionByExternalId/)
  assert.match(block, /notificationExistsWithPayloadValue/)
  assert.match(block, /createNotification\(env, sub\.user_id, 'payment_failed'/)
})

test('commissions notify the representative when earned and when available', () => {
  const src = read('services/repCommission.ts')
  assert.match(src, /createNotification\(env, representativeId!, 'affiliate_commission_earned'/)
  assert.match(src, /createNotification\(env, repId, 'affiliate_commission_available'/)
})
