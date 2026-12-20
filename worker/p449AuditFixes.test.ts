// p449 (Dec 17 deep audit, Lane 05 jobs/quotes/Junk It/invoices):
// regression tests for the backend fix batch. Pure-function behavior
// tests where the logic is pure; source guards where the invariant is
// an SQL shape (following this suite's existing guard-test style --
// guards pin the invariant, they are not behavior proof on their own).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { normalizeQuoteDates } from './services/quoteDates'
import { canCancelJunkIt, canRepostJunkIt, freshBidAvailability } from './services/junkIt'
import { budgetCentsFromBand } from './routes/projects'
import { bookingCivilDay } from './db/queries'
import { displayStatus, todayCivil } from './services/documents'
import { summaryFor } from './services/notify'

const here = dirname(fileURLToPath(import.meta.url))
const src = (rel: string) => readFileSync(join(here, rel), 'utf8')

// ── 137: quote dates ────────────────────────────────────────────────────────
test('137: quote dates dedupe, sort, cap count and horizon, yesterday grace', () => {
  const today = '2026-12-17'
  const dup = normalizeQuoteDates(['2026-12-20', '2026-12-19', '2026-12-20'], today)
  assert.equal(dup.error, null)
  assert.deepEqual(dup.dates, ['2026-12-19', '2026-12-20'])
  const many = normalizeQuoteDates(
    Array.from({ length: 15 }, (_, i) => `2027-01-${String(i + 1).padStart(2, '0')}`), today)
  assert.match(many.error ?? '', /14/)
  const far = normalizeQuoteDates(['2028-06-01'], today)
  assert.match(far.error ?? '', /year/)
  const old = normalizeQuoteDates(['2026-12-10'], today)
  assert.match(old.error ?? '', /past/)
  // Yesterday (ET) is inside the grace window for western pros.
  const grace = normalizeQuoteDates(['2026-12-16'], today)
  assert.equal(grace.error, null)
})

// ── 115/140: Junk It state rules ────────────────────────────────────────────
test('115: an accepted Junk It job can be cancelled; completed cannot', () => {
  assert.equal(canCancelJunkIt('active').ok, true)
  assert.equal(canCancelJunkIt('accepted').ok, true)
  assert.equal(canCancelJunkIt('completed').ok, false)
  assert.equal(canCancelJunkIt('cancelled').ok, false)
})

test('140 (reversed Dec 20, 2026): a cancelled Junk It job can never be reposted — Delete is permanent', () => {
  const future = new Date(Date.now() + 86_400_000).toISOString()
  assert.equal(canRepostJunkIt('cancelled', future).ok, false)
  assert.equal(canRepostJunkIt('expired', future).ok, true)
  assert.equal(canRepostJunkIt('accepted', future).ok, false)
})

// ── 142: bid 'today' ages out ───────────────────────────────────────────────
test('142: a bid saying today only says it on the day it was written', () => {
  const written = new Date()
  const iso = written.toISOString()
  assert.equal(freshBidAvailability('today', iso, written), 'today')
  const twoDaysLater = new Date(written.getTime() + 2 * 86_400_000)
  assert.equal(freshBidAvailability('today', iso, twoDaysLater), null)
  assert.equal(freshBidAvailability('this_week', iso, twoDaysLater), 'this_week')
})

// ── 136: budget band -> cents ───────────────────────────────────────────────
test('136: budget bands derive cents from the label; Not sure maps to none', () => {
  assert.deepEqual(budgetCentsFromBand('Under $250'), { min: null, max: 25_000 })
  assert.deepEqual(budgetCentsFromBand('$250–$500'), { min: 25_000, max: 50_000 })
  assert.deepEqual(budgetCentsFromBand('$500–$1,500'), { min: 50_000, max: 150_000 })
  assert.deepEqual(budgetCentsFromBand('$5,000+'), { min: 500_000, max: null })
  assert.equal(budgetCentsFromBand('Not sure yet'), null)
  assert.equal(budgetCentsFromBand(undefined), null)
})

// ── 126: reminder civil day ─────────────────────────────────────────────────
test('126: an 8pm Eastern timestamp belongs to that Eastern day, not the UTC next day', () => {
  // 2026-12-18T01:00Z is 2026-12-17 20:00 in America/New_York.
  assert.equal(bookingCivilDay('2026-12-18T01:00:00.000Z'), '2026-12-17')
  assert.equal(bookingCivilDay('2026-12-20'), '2026-12-20')
})

// ── 145: document overdue uses the civil (ET) day ───────────────────────────
test('145: displayStatus compares due_date to the ET civil day', () => {
  const doc = { kind: 'invoice', status: 'sent', due_date: '2026-12-16' }
  assert.equal(displayStatus(doc, '2026-12-17'), 'overdue')
  assert.equal(displayStatus(doc, '2026-12-16'), 'sent')
  assert.match(todayCivil(), /^\d{4}-\d{2}-\d{2}$/)
})

// ── 126: reminder copy reads like a reminder on every channel ──────────────
test('126: job_reminder summary never says Booking confirmed', () => {
  const s = summaryFor('job_reminder', { reason: 'day_of_reminder', scheduled_at: '2026-12-20', title: 'Fix the sink' })
  assert.match(s, /^Reminder:/)
  assert.doesNotMatch(s, /confirmed/i)
})

// ── Source guards for SQL invariants ────────────────────────────────────────
test('110 guard: auto-close only ever touches pro-marked-done bookings', () => {
  const q = src('db/queries.ts')
  assert.match(q, /listBookingsForAutoCloseWarning/)
  assert.match(q, /pro_marked_done_at IS NOT NULL[\s\S]{0,200}auto_close_warned_at/)
  assert.doesNotMatch(q, /pro_marked_done_at = COALESCE\(pro_marked_done_at/)
})

test('111/112 guard: one shared $100k cap, $1 floor in the quote route', () => {
  const r = src('routes/quotes.ts')
  assert.match(r, /MAX_QUOTE_CENTS = 100_000_00/)
  assert.match(r, /MIN_QUOTE_CENTS = 100/)
})

test('117 guard: quote insert is conditional on a live project', () => {
  const q = src('db/queries.ts')
  assert.match(q, /INSERT INTO quotes[\s\S]{0,300}SELECT[\s\S]{0,300}status IN \('open', 'quoted'\)/)
})

test('113 guard: reopen revives only auto-declined quotes', () => {
  const q = src('db/queries.ts')
  assert.match(q, /declined_kind = 'auto'/)
  assert.match(q, /declined_kind = 'manual'/)
})

test('123 guard: document delete and item replacement are draft-guarded batches', () => {
  const r = src('routes/documents.ts')
  assert.match(r, /replaceItemsIfDraft/)
  assert.match(r, /DELETE FROM documents WHERE id = \? AND status = 'draft'/)
})

test('124 guard: share returns the existing link; reminder never rotates', () => {
  const r = src('routes/documents.ts')
  assert.match(r, /rotated: false/)
  assert.match(r, /reminder_sent: false/)
})

test('146 guard: document items are bounded and finite-checked', () => {
  const r = src('routes/documents.ts')
  assert.match(r, /DOC_MAX_ITEMS = 100/)
  assert.match(r, /Number\.isFinite\(quantity\)/)
})

test('122 guard: leads feed only counts live owners', () => {
  const q = src('db/queries.ts')
  assert.match(q, /o\.status = 'active' AND o\.deleted_at IS NULL/)
})
