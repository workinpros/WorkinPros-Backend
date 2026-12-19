// p242 — push taps carry the ids the app needs to open the right screen.
// document_id (invoices/estimates), pro_id (Pro review-received),
// quick_job_id and lead_id were in the notification payload but never
// copied into push data; booking notifications that carry only
// booking_id now gain the booking's project / quick job / Junk It id.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { enrichBookingPayload, pushDeepLinkData } from './services/notify'

const here = dirname(fileURLToPath(import.meta.url))

test('invoice/estimate pushes carry document_id (+ conversation when present)', () => {
  for (const type of [
    'invoice_received', 'invoice_payment_reported', 'invoice_paid',
    'invoice_reminder', 'invoice_cancelled',
    'estimate_received', 'estimate_accepted', 'estimate_declined',
  ]) {
    assert.deepEqual(
      pushDeepLinkData(type, { document_id: 'doc-1', conversation_id: 'conv-1', amount_cents: 500, label: 'INV-1' }),
      { type, conversation_id: 'conv-1', document_id: 'doc-1' },
      type,
    )
  }
  // Outside-customer documents have no conversation — document still opens.
  assert.deepEqual(
    pushDeepLinkData('estimate_accepted', { document_id: 'doc-2', label: 'EST-2' }),
    { type: 'estimate_accepted', document_id: 'doc-2' },
  )
})

test('Pro review-received push carries pro_id and booking_id', () => {
  assert.deepEqual(
    pushDeepLinkData('review_received', { booking_id: 'bk-1', rating: 5, reviewer_name: 'Jane', pro_id: 'pro-1' }),
    { type: 'review_received', booking_id: 'bk-1', pro_id: 'pro-1' },
  )
})

test('quick-job, realtor lead, quote, consult and appointment ids ride along', () => {
  assert.deepEqual(
    pushDeepLinkData('new_quick_job', { quick_job_id: 'qj-1', category: 'Plumbing' }),
    { type: 'new_quick_job', quick_job_id: 'qj-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('quick_job_bid', { quick_job_id: 'qj-1', bid_id: 'bid-1', amount_cents: 900 }),
    { type: 'quick_job_bid', quick_job_id: 'qj-1', bid_id: 'bid-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('quick_job_awarded', { quick_job_id: 'qj-1', booking_id: 'bk-1' }),
    { type: 'quick_job_awarded', booking_id: 'bk-1', quick_job_id: 'qj-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('quick_job_reopened', { quick_job_id: 'qj-1' }),
    { type: 'quick_job_reopened', quick_job_id: 'qj-1' },
  )
  // lead_id yes; the lead submitter's account id / name never leave in push.
  assert.deepEqual(
    pushDeepLinkData('realtor_lead', { lead_id: 'lead-1', name: 'Jane', intent: 'buying', user_id: 'user-9' }),
    { type: 'realtor_lead', lead_id: 'lead-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('quote_received', { project_id: 'p-1', quote_id: 'q-1', amount_cents: 100 }),
    { type: 'quote_received', project_id: 'p-1', quote_id: 'q-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('realtor_consult_accepted', { consult_id: 'c-1', realtor_id: 'r-1', requested_at: 'x' }),
    { type: 'realtor_consult_accepted', consult_id: 'c-1', realtor_id: 'r-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('realtor_consult_request', { consult_id: 'c-1', homeowner_id: 'h-1', listing_id: 'lst-1', interest: 'buying' }),
    { type: 'realtor_consult_request', consult_id: 'c-1', listing_id: 'lst-1' },
  )
  assert.deepEqual(
    pushDeepLinkData('appointment_proposed', { conversation_id: 'conv-1', proposal_id: 'prop-1', starts_at: 'x' }),
    { type: 'appointment_proposed', conversation_id: 'conv-1', proposal_id: 'prop-1' },
  )
  // Admin quick-job cancel: quick_job_id with no booking_id now survives.
  assert.deepEqual(
    pushDeepLinkData('booking_cancelled', { quick_job_id: 'qj-1', reason: 'x' }),
    { type: 'booking_cancelled', quick_job_id: 'qj-1' },
  )
})

test('types with no app routing id stay type-only; secrets/externals never copied', () => {
  assert.deepEqual(pushDeepLinkData('verification_approved', { tier: 1 }), { type: 'verification_approved' })
  assert.deepEqual(pushDeepLinkData('verification_denied', { reason: 'x' }), { type: 'verification_denied' })
  assert.deepEqual(pushDeepLinkData('price_change', { plan: 'pro_monthly', old_price_cents: 1 }), { type: 'price_change' })
  assert.deepEqual(
    pushDeepLinkData('payment_failed', { invoice_id: 'in_external', source: 'stripe' }),
    { type: 'payment_failed' },
    'external billing id is not a routing id',
  )
  assert.deepEqual(
    pushDeepLinkData('affiliate_commission_earned', { amount_cents: 300, payment_key: 'k' }),
    { type: 'affiliate_commission_earned' },
  )
  assert.deepEqual(
    pushDeepLinkData('affiliate_commission_available', { amount_cents: 300, count: 1 }),
    { type: 'affiliate_commission_available' },
  )
  // Non-string / empty ids are dropped, never guessed.
  assert.deepEqual(
    pushDeepLinkData('realtor_lead', { lead_id: null, quick_job_id: '', document_id: 7 }),
    { type: 'realtor_lead' },
  )
})

function bookingDb(row: any) {
  return {
    prepare(sql: string) {
      assert.match(sql, /FROM bookings/)
      return { bind: () => ({ async first() { return row } }) }
    },
  } as any
}

test('booking-only payloads gain the job id; existing ids are never overwritten', async () => {
  const project = await enrichBookingPayload(
    bookingDb({ project_id: 'p-1', quick_job_id: null, junk_it_id: null }),
    { booking_id: 'bk-1' },
  )
  assert.deepEqual(pushDeepLinkData('booking_confirmed', project),
    { type: 'booking_confirmed', project_id: 'p-1', booking_id: 'bk-1' })

  const quick = await enrichBookingPayload(
    bookingDb({ project_id: null, quick_job_id: 'qj-1', junk_it_id: null }),
    { booking_id: 'bk-2', reason: 'x' },
  )
  assert.deepEqual(pushDeepLinkData('booking_cancelled', quick),
    { type: 'booking_cancelled', booking_id: 'bk-2', quick_job_id: 'qj-1' })

  const junk = await enrichBookingPayload(
    bookingDb({ project_id: null, quick_job_id: null, junk_it_id: 'j-1' }),
    { booking_id: 'bk-3' },
  )
  assert.deepEqual(pushDeepLinkData('review_request', junk),
    { type: 'review_request', booking_id: 'bk-3', junk_it_id: 'j-1' })

  // Already specific: no lookup at all (db would throw), payload untouched.
  const untouched = { booking_id: 'bk-4', project_id: 'p-9' }
  assert.equal(await enrichBookingPayload({ prepare() { throw new Error('no lookup') } } as any, untouched), untouched)
  // No booking / unknown booking: payload as-is.
  assert.deepEqual(await enrichBookingPayload(bookingDb(null), { booking_id: 'gone' }), { booking_id: 'gone' })
  assert.deepEqual(await enrichBookingPayload(bookingDb(null), { lead_id: 'l-1' }), { lead_id: 'l-1' })
})

test('the recipient stamp: push data carries the recipient user_id, never the payload one', () => {
  // Recipient given: stamped, alongside the routing ids.
  assert.deepEqual(
    pushDeepLinkData('message_received', { conversation_id: 'conv-1' }, 'me-1'),
    { type: 'message_received', conversation_id: 'conv-1', user_id: 'me-1' },
  )
  // A payload user_id (the other party) never wins over the recipient.
  assert.deepEqual(
    pushDeepLinkData('realtor_lead', { lead_id: 'lead-1', user_id: 'user-9' }, 'me-2'),
    { type: 'realtor_lead', lead_id: 'lead-1', user_id: 'me-2' },
  )
  // No recipient argument: no stamp (older callers unaffected).
  assert.deepEqual(
    pushDeepLinkData('message_received', { conversation_id: 'conv-1' }),
    { type: 'message_received', conversation_id: 'conv-1' },
  )
})

test('createNotification sends pushDeepLinkData and enriches bookings (wiring)', () => {
  const src = readFileSync(join(here, 'services/notify.ts'), 'utf8')
  assert.match(src, /const deep = pushDeepLinkData\(type, enrichedPayload, userId\)/)
  assert.match(src, /enrichedPayload = await enrichBookingPayload\(env\.DB, enrichedPayload\)/)
})
