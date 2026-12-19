import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const queries = readFileSync(path.join(root, 'db/queries.ts'), 'utf8')
const route = readFileSync(path.join(root, 'routes/bookings.ts'), 'utf8')

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `${start} .. ${end}`)
  return source.slice(from, to)
}

test('accepted quotes create a booking on that project id', () => {
  const accept = sliceBetween(queries, 'export async function acceptQuoteTx', 'function parseAvailableDates')
  assert.match(accept, /INSERT INTO bookings \(id, source_type, source_id, project_id, homeowner_id, pro_id, amount_cents, scheduled_at\)/)
  assert.match(accept, /SELECT \?, 'quote', \?, p\.id,/)
  assert.match(accept, /scheduled = wanted/)
  assert.doesNotMatch(accept, /project_id:\s*title|scheduled_at:\s*address/)
})

test('quick-job bookings are the existing rows that have no project id', () => {
  const award = sliceBetween(queries, 'export async function awardBidTx', 'export async function getBookingById')
  assert.match(award, /INSERT INTO bookings \(id, source_type, source_id, quick_job_id, homeowner_id, pro_id, amount_cents, scheduled_at\)/)
  assert.doesNotMatch(award, /project_id/)
})

test('GET /bookings unpaged returns the account full booking list and has no month filter', () => {
  const list = sliceBetween(queries, 'export async function listBookingsForUser', 'export async function updateBooking')
  assert.match(list, /listBookingsPage\(db, userId, role, 200, cursor\)/)
  assert.doesNotMatch(list, /LIMIT 200|OFFSET|scheduled_at >=|month/)
  const page = sliceBetween(queries, 'export async function listBookingsPage', 'export function zonedDateKeyOffset')
  assert.match(page, /role === 'pro' \? 'pro_id' : 'homeowner_id'/)
  assert.match(page, /ORDER BY \(b\.scheduled_at IS NULL\), b\.scheduled_at ASC, b\.created_at DESC, b\.id ASC/)
  const select = sliceBetween(queries, 'const BOOKING_LIST_SELECT', 'export async function listBookingsPage')
  assert.match(select, /SELECT b\.\*/)
  assert.match(select, /LEFT JOIN projects p ON p\.id = b\.project_id/)
  const handler = sliceBetween(route, "bookingsRouter.get('/bookings'", "bookingsRouter.get('/pro/availability'")
  assert.match(handler, /if \(!hasCursor && !hasLimit\)/)
  assert.match(handler, /listBookingsForUser\(c\.env\.DB, c\.get\('userId'\), c\.get\('role'\)\)/)
  assert.match(handler, /return c\.json\(\{ bookings: rows \}\)/)
  assert.match(handler, /listBookingsPage/)
  const web = readFileSync(path.join(root, '../frontend/src/lib/api.ts'), 'utf8')
  assert.match(web, /list: \(\) => get\('\/bookings'\)/)
})
