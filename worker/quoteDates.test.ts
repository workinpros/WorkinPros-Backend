import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  QUOTE_DATE_FORMAT,
  QUOTE_DATE_PAST,
  QUOTE_DATE_REQUIRED,
  normalizeQuoteDates,
  quoteTodayKey,
} from './services/quoteDates'

const root = path.dirname(fileURLToPath(import.meta.url))

test('a US evening stays on the New York civil date', () => {
  const evening = new Date('2026-10-28T01:00:00Z')
  assert.equal(evening.toISOString().slice(0, 10), '2026-10-28')
  assert.equal(quoteTodayKey(evening), '2026-10-27')
  const offered = normalizeQuoteDates(['2026-10-27', ' 2026-11-02 '], quoteTodayKey(evening))
  assert.equal(offered.error, null)
  assert.deepEqual(offered.dates, ['2026-10-27', '2026-11-02'])
  // p449 (audit 137): one-day grace -- NY 'today' is 2026-10-27, so the
  // 26th is still offerable by a Pacific/Hawaii pro in their evening;
  // the 25th is past everywhere in the US.
  assert.equal(normalizeQuoteDates(['2026-10-26'], quoteTodayKey(evening)).error, null)
  assert.equal(normalizeQuoteDates(['2026-10-25'], quoteTodayKey(evening)).error, QUOTE_DATE_PAST)
})

test('the New York day rolls at local midnight, including the month boundary and winter', () => {
  assert.equal(quoteTodayKey(new Date('2026-11-01T03:30:00Z')), '2026-10-31')
  assert.equal(normalizeQuoteDates(['2026-10-31'], '2026-10-31').error, null)
  assert.equal(quoteTodayKey(new Date('2026-11-01T04:30:00Z')), '2026-11-01')
  // p449 grace: 2026-10-31 is yesterday in NY but still today out west.
  assert.equal(normalizeQuoteDates(['2026-10-31'], '2026-11-01').error, null)
  assert.equal(normalizeQuoteDates(['2026-10-30'], '2026-11-01').error, QUOTE_DATE_PAST)
  assert.equal(quoteTodayKey(new Date('2026-01-15T04:30:00Z')), '2026-01-14')
  assert.equal(quoteTodayKey(new Date('2026-01-15T05:30:00Z')), '2026-01-15')
})

test('ordinary quote dates are stored unchanged and still require a real day', () => {
  const today = '2026-10-27'
  // p449: offered days are deduped and stored earliest-first.
  assert.deepEqual(normalizeQuoteDates(['2026-11-02', '2026-10-27'], today), {
    dates: ['2026-10-27', '2026-11-02'],
    error: null,
  })
  assert.equal(normalizeQuoteDates([], today).error, QUOTE_DATE_REQUIRED)
  assert.equal(normalizeQuoteDates(['10/27/2026'], today).error, QUOTE_DATE_FORMAT)
  assert.equal(normalizeQuoteDates(['2026-02-31'], today).error, QUOTE_DATE_FORMAT)
  assert.equal(normalizeQuoteDates(['2026-02-29'], today).error, QUOTE_DATE_FORMAT)
  assert.equal(normalizeQuoteDates(['2026-04-31'], today).error, QUOTE_DATE_FORMAT)
  assert.deepEqual(normalizeQuoteDates(['2024-02-29'], '2024-02-29'), { dates: ['2024-02-29'], error: null })
  assert.equal(normalizeQuoteDates(['2026-10-01'], today).error, QUOTE_DATE_PAST)
})

test('the quote route uses the New York civil day and does not rewrite the date strings', () => {
  const route = readFileSync(path.join(root, 'routes/quotes.ts'), 'utf8')
  assert.match(route, /normalizeQuoteDates\(b\.available_dates, quoteTodayKey\(\)\)/)
  assert.doesNotMatch(route, /toISOString\(\)\.slice\(0, 10\)/)
  assert.match(route, /available_dates: availableDates/)
})
