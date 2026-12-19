// #170: every notice kind gets an alert-choice group — job
// finished/completed, profile checks, and the payment kinds can
// now be turned off in Settings; payment_failed stays always-on
// on purpose (p453).
import assert from 'node:assert/strict'
import test from 'node:test'
import { channelsFor } from './services/notify'

test('#170 groups gate their kinds (email + in-app)', () => {
  const off = (group: string) => ({ [group]: { email: false, in_app: false } })
  for (const ty of ['job_marked_finished', 'booking_completed']) {
    const ch = channelsFor(off('job_updates'), ty)
    assert.equal(ch.email, false, ty + ' email')
    assert.equal(ch.in_app, false, ty + ' in_app')
    assert.equal(channelsFor({}, ty).email, true, ty + ' default on')
  }
  for (const ty of ['verification_approved', 'verification_denied']) {
    assert.equal(channelsFor(off('profile_checks'), ty).email, false, ty)
    assert.equal(channelsFor({}, ty).in_app, true, ty + ' default on')
  }
  for (const ty of ['price_change', 'payment_refunded', 'payment_offline',
    'payment_claim_submitted', 'payment_claim_refunded', 'payment_claim_denied']) {
    assert.equal(channelsFor(off('payments'), ty).email, false, ty)
    assert.equal(channelsFor(off('payments'), ty).in_app, false, ty + ' in_app')
  }
  // The reopened-quick-job kind rides the lead-alerts group.
  assert.equal(channelsFor(off('preferred_project'), 'quick_job_reopened').email, false)
})

test('#170 payment_failed is never silenced by the payments switch (p453)', () => {
  const ch = channelsFor({ payments: { email: false, in_app: false } }, 'payment_failed')
  assert.equal(ch.email, true)
  assert.equal(ch.in_app, true)
})

test('#170 per-type entries still gate their own kind', () => {
  assert.equal(channelsFor({ booking_completed: { email: false } }, 'booking_completed').email, false)
  assert.equal(channelsFor({ job_updates: { email: false } }, 'booking_completed').in_app, true)
})
