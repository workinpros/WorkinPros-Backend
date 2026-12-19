// #246: the four money notices exist and follow the delivery rules —
// the subscription three are always delivered (same rule as
// payment_failed, p453: a member must always hear about their own
// membership changing), and the affiliate payout notice rides the
// payout alerts group like the other affiliate kinds.
import assert from 'node:assert/strict'
import test from 'node:test'
import { channelsFor } from './services/notify'

const ALL_OFF = {
  payments: { email: false, in_app: false },
  payout_captured: { email: false, in_app: false },
  booking_confirmed: { email: false, in_app: false },
  quote_received: { email: false, in_app: false },
  preferred_project: { email: false, in_app: false },
  message_received: { email: false, in_app: false },
  review_request: { email: false, in_app: false },
  job_updates: { email: false, in_app: false },
  profile_checks: { email: false, in_app: false },
}

test('#246 subscription money notices are never silenced by settings', () => {
  for (const ty of ['subscription_cancelling', 'subscription_ended', 'plan_switched']) {
    const ch = channelsFor(ALL_OFF as any, ty as any)
    assert.equal(ch.email, true, ty + ' email stays on')
    assert.equal(ch.in_app, true, ty + ' in_app stays on')
    assert.equal(channelsFor({}, ty as any).email, true, ty + ' default on')
  }
})

test('#246 affiliate payout notice rides the payout group', () => {
  const off = channelsFor({ payout_captured: { email: false, in_app: false } } as any, 'affiliate_payout_sent' as any)
  assert.equal(off.email, false)
  assert.equal(off.in_app, false)
  const on = channelsFor({}, 'affiliate_payout_sent' as any)
  assert.equal(on.email, true)
  assert.equal(on.in_app, true)
})
