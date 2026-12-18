import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertTrialUntilDate,
  endOfZonedDayUnix,
  parseIsoDate,
  remainingTrialDays,
  stripeSubscriptionTrialParams,
  trialPeriodEndIso,
  type TrialOffer,
} from './services/siteSettings'

test('parseIsoDate accepts real calendar days and rejects junk', () => {
  assert.equal(parseIsoDate('2026-06-15'), '2026-06-15')
  assert.equal(parseIsoDate(' 2026-06-15T12:00 '), '2026-06-15')
  assert.equal(parseIsoDate('2026-02-31'), null)
  assert.equal(parseIsoDate('06/15/2026'), null)
  assert.equal(parseIsoDate(''), null)
})

test('end of June 15 2026 in New York is 03:59:59 UTC the next day (EDT)', () => {
  const unix = endOfZonedDayUnix('2026-06-15')
  assert.equal(unix, Date.parse('2026-06-16T03:59:59Z') / 1000)
})

test('end of January 15 2026 in New York is 04:59:59 UTC the next day (EST)', () => {
  const unix = endOfZonedDayUnix('2026-01-15')
  assert.equal(unix, Date.parse('2026-01-16T04:59:59Z') / 1000)
})

test('assertTrialUntilDate rejects past dates and far-future dates', () => {
  const now = Date.parse('2026-06-01T12:00:00Z')
  assert.equal(assertTrialUntilDate('2026-06-15', now), '2026-06-15')
  assert.throws(() => assertTrialUntilDate('2026-05-01', now), /future|today/)
  assert.throws(() => assertTrialUntilDate('2030-06-15', now), /2 years/)
  assert.throws(() => assertTrialUntilDate('not-a-date', now), /valid/)
})

test('Stripe params use trial_end for a calendar date and trial_period_days for a duration', () => {
  const until: TrialOffer = {
    mode: 'until',
    days: 14,
    until: '2026-06-15',
    endUnix: 1_782_000_000,
    active: true,
  }
  assert.deepEqual(stripeSubscriptionTrialParams(until), { trial_end: '1782000000' })
  assert.deepEqual(
    stripeSubscriptionTrialParams(until, true),
    { 'subscription_data[trial_end]': '1782000000' },
  )
  const days: TrialOffer = {
    mode: 'days', days: 30, until: null, endUnix: null, active: true,
  }
  assert.deepEqual(stripeSubscriptionTrialParams(days), { trial_period_days: '30' })
  assert.deepEqual(
    stripeSubscriptionTrialParams({ ...days, active: false }),
    {},
  )
})

test('remaining days and period-end ISO follow the calendar timestamp', () => {
  const endUnix = Date.parse('2026-06-16T03:59:59Z') / 1000
  const now = Date.parse('2026-06-01T12:00:00Z')
  assert.equal(remainingTrialDays(endUnix, now), 15)
  const trial: TrialOffer = {
    mode: 'until', days: 15, until: '2026-06-15', endUnix, active: true,
  }
  assert.equal(trialPeriodEndIso(trial, 30, now), '2026-06-16T03:59:59.000Z')
  assert.match(
    trialPeriodEndIso({ mode: 'days', days: 7, until: null, endUnix: null, active: true }, 30, now),
    /^2026-06-08T/,
  )
})
