import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  categoriesIncludeJunkRemoval,
  junkItAlertEligible,
  type JunkItAlertCandidate,
} from './services/junkItFanout'
import { channelsFor, summaryFor, titleFor } from './services/notify'

const base: JunkItAlertCandidate = {
  pro_id: 'pro-1',
  is_owner: false,
  offers_junk_removal: true,
  alerts_on: true,
  sub_ok: true,
  cooled_down: false,
  already_notified: false,
  distance_mi: 8,
  radius_mi: 25,
}

test('junk removal category detection matches the board eligibility rule', () => {
  assert.equal(categoriesIncludeJunkRemoval('["Junk removal"]'), true)
  assert.equal(categoriesIncludeJunkRemoval('["Roofing", "Junk Removal"]'), true)
  assert.equal(categoriesIncludeJunkRemoval('["Roofing"]'), false)
  assert.equal(categoriesIncludeJunkRemoval('[]'), false)
  assert.equal(categoriesIncludeJunkRemoval('not json'), false)
  assert.equal(categoriesIncludeJunkRemoval(null), false)
})

test('eligible: junk removal pro inside his Junk It radius with alerts on', () => {
  assert.equal(junkItAlertEligible(base), true)
  assert.equal(junkItAlertEligible({ ...base, distance_mi: 25 }), true)
})

test('not eligible: outside the radius, owner, wrong trade, alerts off, bad sub', () => {
  assert.equal(junkItAlertEligible({ ...base, distance_mi: 25.1 }), false)
  assert.equal(junkItAlertEligible({ ...base, is_owner: true }), false)
  assert.equal(junkItAlertEligible({ ...base, offers_junk_removal: false }), false)
  assert.equal(junkItAlertEligible({ ...base, alerts_on: false }), false)
  assert.equal(junkItAlertEligible({ ...base, sub_ok: false }), false)
})

test('not eligible: cooled down or already alerted for this request', () => {
  assert.equal(junkItAlertEligible({ ...base, cooled_down: true }), false)
  assert.equal(junkItAlertEligible({ ...base, already_notified: true }), false)
})

test('"Any" radius means no distance limit — even with no search center', () => {
  assert.equal(junkItAlertEligible({ ...base, radius_mi: null, distance_mi: 900 }), true)
  assert.equal(junkItAlertEligible({ ...base, radius_mi: null, distance_mi: null }), true)
})

test('a set radius with no search center cannot be judged — not eligible', () => {
  assert.equal(junkItAlertEligible({ ...base, distance_mi: null }), false)
})

test('the Junk It job alerts switch gates the new type, independently', () => {
  assert.equal(channelsFor({}, 'junk_it_new_job').in_app, true)
  assert.equal(channelsFor({}, 'junk_it_new_job').browser, true)
  const off = { junk_it_job_alerts: { in_app: false } }
  assert.equal(channelsFor(off, 'junk_it_new_job').in_app, false)
  assert.equal(channelsFor(off, 'junk_it_new_job').browser, false)
  // Independent: the alerts switch does not touch other Junk It types,
  // and other groups do not touch the alerts.
  assert.equal(channelsFor(off, 'junk_it_bid').in_app, true)
  assert.equal(channelsFor({ booking_confirmed: { in_app: false } }, 'junk_it_new_job').in_app, true)
})

test('alert copy: title and distance-aware body', () => {
  assert.equal(titleFor('junk_it_new_job'), 'New Junk It job nearby')
  assert.equal(
    summaryFor('junk_it_new_job', { distance_mi: 8.4 }),
    'A homeowner posted a junk removal request 8 miles away. View photos and place your bid.',
  )
  assert.equal(
    summaryFor('junk_it_new_job', { distance_mi: 1 }),
    'A homeowner posted a junk removal request 1 mile away. View photos and place your bid.',
  )
  assert.equal(
    summaryFor('junk_it_new_job', {}),
    'A homeowner posted a junk removal request near you. View photos and place your bid.',
  )
})
