import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEAL_SIDES, LISTING_STATUSES, isValidDateString, parseListingMetric,
} from './services/realtorForms'

test('#203: date strings must be real dates', () => {
  assert.equal(isValidDateString('2099-01-01'), true)
  assert.equal(isValidDateString('2026-02-28'), true)
  assert.equal(isValidDateString('2026-02-30'), false) // rolls over: not a real day
  assert.equal(isValidDateString('2026-13-01'), false)
  assert.equal(isValidDateString('not-a-date'), false)
  assert.equal(isValidDateString(''), false)
  assert.equal(isValidDateString(null), false)
  assert.equal(isValidDateString(20260101), false)
  assert.equal(isValidDateString('2099-01-01T10:00:00.000Z'), true)
})

test('#203: listing metrics are finite, non-negative and sane', () => {
  assert.deepEqual(parseListingMetric(null, 'beds'), { ok: true, value: null })
  assert.deepEqual(parseListingMetric('', 'sqft'), { ok: true, value: null })
  assert.deepEqual(parseListingMetric(3, 'beds'), { ok: true, value: 3 })
  assert.deepEqual(parseListingMetric('2.5', 'baths'), { ok: true, value: 2.5 })
  assert.deepEqual(parseListingMetric(1500, 'sqft'), { ok: true, value: 1500 })
  assert.equal(parseListingMetric(-1, 'beds').ok, false)
  assert.equal(parseListingMetric('abc', 'baths').ok, false)
  assert.equal(parseListingMetric(Number.NaN, 'sqft').ok, false)
  assert.equal(parseListingMetric(101, 'beds').ok, false)
  assert.equal(parseListingMetric(1500.5, 'sqft').ok, false)
  assert.equal(parseListingMetric(10000001, 'sqft').ok, false)
})

test('#203: known value sets match the table CHECKs', () => {
  assert.deepEqual([...LISTING_STATUSES], ['active', 'pending', 'sold', 'hidden'])
  assert.deepEqual([...DEAL_SIDES], ['buyer', 'seller', 'both'])
})
