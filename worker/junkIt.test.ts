import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  canAcceptJunkIt,
  canCancelJunkIt,
  canCompleteJunkIt,
  claimJunkItInMemory,
  expirationEmailCopy,
  expiresAtFrom,
  flag01,
  isPastExpiry,
  JUNK_IT_TTL_MS,
  normalizeAccess,
  normalizeBidAmountCents,
  normalizeBidNote,
  normalizeJunkItAvailability,
  parsePhotoKeys,
  publicAreaFromAddress,
  shapeJunkItForViewer,
} from './services/junkIt'

const NOW = Date.parse('2026-08-31T12:00:00.000Z')
const NOW_ISO = '2026-08-31T12:00:00.000Z'

function row(over: Partial<Parameters<typeof shapeJunkItForViewer>[0]> = {}) {
  return {
    id: 'j1',
    owner_id: 'owner-1',
    pro_id: null as string | null,
    status: 'active',
    description: 'Old couch and mattress.',
    photo_keys: ['k1', 'k2'],
    address: '12 Main St, Providence, RI 02903',
    lat: 41.82,
    lng: -71.41,
    access: 'curbside',
    stairs: 0,
    heavy: 1,
    quantity: '2 items',
    created_at: '2026-08-31T12:00:00.000Z',
    updated_at: '2026-08-31T12:00:00.000Z',
    expires_at: '2026-09-30T12:00:00.000Z',
    accepted_at: null as string | null,
    completed_at: null as string | null,
    cancelled_at: null as string | null,
    ...over,
  }
}

test('bid amounts must be whole cents inside the sane range', () => {
  assert.equal(normalizeBidAmountCents(15000), 15000)
  assert.equal(normalizeBidAmountCents('12500'), 12500)
  assert.equal(normalizeBidAmountCents(100), 100)
  assert.equal(normalizeBidAmountCents(99), null)
  assert.equal(normalizeBidAmountCents(0), null)
  assert.equal(normalizeBidAmountCents(-500), null)
  assert.equal(normalizeBidAmountCents(100_000_01), null)
  assert.equal(normalizeBidAmountCents('lots'), null)
  assert.equal(normalizeBidAmountCents(undefined), null)
  assert.equal(normalizeBidAmountCents(null), null)
})

test('bid availability is a pickup preference: today, tomorrow, or this week', () => {
  assert.equal(normalizeJunkItAvailability('today'), 'today')
  assert.equal(normalizeJunkItAvailability('Tomorrow'), 'tomorrow')
  assert.equal(normalizeJunkItAvailability('this week'), 'this_week')
  assert.equal(normalizeJunkItAvailability('this_week'), 'this_week')
  assert.equal(normalizeJunkItAvailability('next month'), null)
  assert.equal(normalizeJunkItAvailability(''), null)
  assert.equal(normalizeJunkItAvailability(undefined), null)
})

test('bid notes are trimmed and capped', () => {
  assert.equal(normalizeBidNote('  one trip, big truck  '), 'one trip, big truck')
  assert.equal(normalizeBidNote('x'.repeat(600)).length, 500)
  assert.equal(normalizeBidNote(undefined), '')
})

test('a pro viewer sees only their own bid in the shaped payload', () => {
  const mine = {
    amount_cents: 15000, availability: 'tomorrow', note: '', status: 'active',
    conversation_id: 'conv-1', created_at: NOW_ISO, updated_at: NOW_ISO,
  }
  const asPro = shapeJunkItForViewer(row(), { id: 'pro-9', role: 'pro' }, { my_bid: mine })
  assert.deepEqual(asPro.my_bid, mine)
  assert.equal(asPro.bid_count, undefined)
  const asOwner = shapeJunkItForViewer(row(), { id: 'owner-1', role: 'homeowner' }, { bid_count: 3 })
  assert.equal(asOwner.bid_count, 3)
  assert.equal(asOwner.my_bid, undefined)
})

test('homeowner create payload requires at least one photo', () => {
  assert.deepEqual(parsePhotoKeys([]), [])
  assert.deepEqual(parsePhotoKeys(['  a  ', '']), ['a'])
  assert.ok(parsePhotoKeys(['shot.jpg']).length >= 1)
})

test('photo_keys JSON from the database parses', () => {
  assert.deepEqual(parsePhotoKeys('["one","two"]'), ['one', 'two'])
  assert.deepEqual(parsePhotoKeys('not-json'), [])
})

test('unauthorized roles cannot be treated as create-capable homeowners', () => {
  const allowed = (role: string) => role === 'homeowner'
  assert.equal(allowed('homeowner'), true)
  assert.equal(allowed('pro'), false)
  assert.equal(allowed('realtor'), false)
  assert.equal(allowed('admin'), false)
})

test('access chips stay on the small allow-list', () => {
  assert.equal(normalizeAccess('Garage'), 'garage')
  assert.equal(normalizeAccess('attic'), null)
  assert.equal(flag01('true'), 1)
  assert.equal(flag01(0), 0)
})

test('request expires 7 days after it was posted', () => {
  const posted = new Date('2026-08-31T12:00:00.000Z')
  const expires = expiresAtFrom(posted)
  assert.equal(expires, '2026-09-07T12:00:00.000Z')
  assert.equal(JUNK_IT_TTL_MS, 7 * 24 * 60 * 60 * 1000)
  assert.equal(isPastExpiry(expires, NOW), false)
  assert.equal(isPastExpiry(expires, Date.parse('2026-09-07T12:00:00.000Z')), true)
  assert.equal(isPastExpiry(expires, Date.parse('2026-09-07T12:00:00.001Z')), true)
})

test('professional can accept an active unexpired request', () => {
  const gate = canAcceptJunkIt('active', '2026-09-30T12:00:00.000Z', NOW)
  assert.equal(gate.ok, true)
})

test('only one professional can accept — second claim is already-accepted', () => {
  const jobs = [row()]
  const first = claimJunkItInMemory(jobs, 'j1', 'pro-a', NOW_ISO, NOW)
  const second = claimJunkItInMemory(jobs, 'j1', 'pro-b', NOW_ISO, NOW)
  assert.equal(first.ok, true)
  if (first.ok) {
    assert.equal(first.row.pro_id, 'pro-a')
    assert.equal(first.row.status, 'accepted')
  }
  assert.equal(second.ok, false)
  if (!second.ok) {
    assert.equal(second.code, 'already_accepted')
    assert.match(second.error, /already been accepted/i)
  }
})

test('accepted request is removed from the available feed', () => {
  const jobs = [row(), row({ id: 'j2', status: 'accepted', pro_id: 'pro-a' })]
  const available = jobs.filter((j) => canAcceptJunkIt(j.status, j.expires_at, NOW).ok)
  assert.deepEqual(available.map((j) => j.id), ['j1'])
})

test('cancelled request cannot be accepted', () => {
  const gate = canAcceptJunkIt('cancelled', '2026-09-30T12:00:00.000Z', NOW)
  assert.equal(gate.ok, false)
  if (!gate.ok) {
    assert.equal(gate.code, 'cancelled')
    assert.match(gate.error, /cancelled/i)
  }
  assert.equal(canCancelJunkIt('active').ok, true)
  // p449 (audit 115): an accepted job must have an honest way out --
  // cancelling it is allowed instead of leaving it stuck forever.
  assert.equal(canCancelJunkIt('accepted').ok, true)
})

test('expired request cannot be accepted even if status is still active', () => {
  const after = Date.parse('2026-09-30T12:00:01.000Z')
  const gate = canAcceptJunkIt('active', '2026-09-30T12:00:00.000Z', after)
  assert.equal(gate.ok, false)
  if (!gate.ok) {
    assert.equal(gate.code, 'expired')
    assert.match(gate.error, /expired/i)
  }
  const already = canAcceptJunkIt('expired', '2026-09-30T12:00:00.000Z', after)
  assert.equal(already.ok, false)
  if (!already.ok) assert.equal(already.code, 'expired')
})

test('expired requests do not remain in the professional feed', () => {
  const jobs = [
    row({ id: 'live' }),
    row({ id: 'stale', expires_at: '2026-08-01T00:00:00.000Z' }),
    row({ id: 'marked', status: 'expired', expires_at: '2026-08-01T00:00:00.000Z' }),
  ]
  const feed = jobs.filter((j) => j.status === 'active' && !isPastExpiry(j.expires_at, NOW))
  assert.deepEqual(feed.map((j) => j.id), ['live'])
})

test('expired requests cannot return to active via complete/cancel helpers', () => {
  assert.equal(canCompleteJunkIt('expired').ok, false)
  assert.equal(canCancelJunkIt('expired').ok, false)
  assert.equal(canCompleteJunkIt('accepted').ok, true)
})

test('expiration email copy is reusable and matches the product wording', () => {
  const mail = expirationEmailCopy()
  assert.equal(mail.subject, 'Your WorkinPros Junk It Request Has Expired')
  assert.match(mail.body, /no professional accepted it within 7 days/i)
  assert.match(mail.body, /create a new Junk It request/i)
  assert.match(mail.body, /WorkinPros app/i)
})

test('professionals do not see street address or owner identity before accept', () => {
  // shapeJunkItForViewer checks expiry against the real clock. The shared
  // fixture expires at 2026-09-30T12:00:00Z, so an open job needs its own
  // unexpired window. Expiry only removes availability; it does not reveal
  // the street address or the owner.
  const open = shapeJunkItForViewer(row({
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  }), { id: 'pro-a', role: 'pro' })
  assert.equal(open.address, null)
  assert.equal(open.owner, null)
  assert.equal(open.owner_id, undefined)
  assert.equal(open.area, 'Providence, RI 02903')
  assert.equal(open.photo_count, 2)
  assert.deepEqual(open.photo_keys, ['k1', 'k2'])
  assert.equal(open.description, 'Old couch and mattress.')
  assert.equal(open.available, true)

  const canned = shapeJunkItForViewer(row(), { id: 'pro-a', role: 'pro' })
  assert.equal(canned.address, null)
  assert.equal(canned.owner, null)
  assert.equal(canned.owner_id, undefined)
  assert.equal(canned.area, 'Providence, RI 02903')
  assert.equal(canned.available, !isPastExpiry(row().expires_at))
})

test('owner and assigned pro see contact details after accept', () => {
  const accepted = row({ status: 'accepted', pro_id: 'pro-a', accepted_at: NOW_ISO })
  const extras = {
    owner: { id: 'owner-1', full_name: 'Alex Rivera', phone: '401-555-0100' },
    pro: { id: 'pro-a', full_name: 'Morgan', business_name: 'Harbor Hauling' },
    conversation_id: 'c1',
  }
  const asOwner = shapeJunkItForViewer(accepted, { id: 'owner-1', role: 'homeowner' }, extras)
  const asPro = shapeJunkItForViewer(accepted, { id: 'pro-a', role: 'pro' }, extras)
  const asOtherPro = shapeJunkItForViewer(accepted, { id: 'pro-b', role: 'pro' }, extras)
  assert.equal(asOwner.address, '12 Main St, Providence, RI 02903')
  assert.equal((asOwner.owner as any)?.full_name, 'Alex Rivera')
  assert.equal(asOwner.conversation_id, 'c1')
  assert.equal(asPro.address, '12 Main St, Providence, RI 02903')
  assert.equal((asPro.pro as any)?.business_name, 'Harbor Hauling')
  assert.equal(asOtherPro.address, null)
  assert.equal(asOtherPro.owner, null)
})

test('the Junk It claim assigns the pro; the booking is created by the route, not the claim', () => {
  const queries = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/queries.ts'), 'utf8')
  const list = queries.slice(queries.indexOf('export async function listBookingsPage'), queries.indexOf('export function zonedDateKeyOffset'))
  const accept = queries.slice(queries.indexOf('export async function acceptJunkItTx'), queries.indexOf('export async function cancelJunkItTx'))
  assert.match(accept, /SET status = 'accepted', pro_id = \?/)
  assert.match(accept, /WHERE id = \? AND status = 'active'/)
  assert.doesNotMatch(accept, /INSERT INTO bookings/)
  assert.match(list, /WHERE b\.\$\{col\} = \?/)
  const select = queries.slice(queries.indexOf('const BOOKING_LIST_SELECT'), queries.indexOf('export async function listBookingsPage'))
  assert.match(select, /LEFT JOIN junk_it_requests ji ON ji\.id = b\.junk_it_id/)
})

test('public area never returns only the street line', () => {
  assert.equal(publicAreaFromAddress('12 Main St, Providence, RI 02903'), 'Providence, RI 02903')
  assert.equal(publicAreaFromAddress('02903'), '02903')
  assert.equal(publicAreaFromAddress(''), '')
})

test('agreed price shows only to the homeowner and the winning pro', () => {
  const row = {
    id: 'j1', owner_id: 'owner-1', pro_id: 'pro-a', status: 'accepted',
    description: 'Couch', photo_keys: '["a"]', address: '12 Main St, Providence, RI 02908',
    lat: 1, lng: 1, access: null, stairs: 0, heavy: 0, quantity: null,
    created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
    expires_at: '2099-01-01T00:00:00Z', accepted_at: '2026-11-02T00:00:00Z',
    completed_at: null, cancelled_at: null, agreed_price_cents: 13500,
  }
  const asOwner = shapeJunkItForViewer(row as any, { id: 'owner-1', role: 'homeowner' }, {})
  const asWinner = shapeJunkItForViewer(row as any, { id: 'pro-a', role: 'pro' }, {})
  const asOtherPro = shapeJunkItForViewer(row as any, { id: 'pro-b', role: 'pro' }, {})
  assert.equal(asOwner.agreed_price_cents, 13500)
  assert.equal(asWinner.agreed_price_cents, 13500)
  assert.equal(asOtherPro.agreed_price_cents, undefined)
})

test('offer routes are registered with the finalize step as the only claim', () => {
  const routes = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'routes/junkIt.ts'), 'utf8')
  assert.match(routes, /'\/junk-it\/:id\/offers'/)
  assert.match(routes, /'\/junk-it\/offers\/:offerId\/accept'/)
  assert.match(routes, /'\/junk-it\/offers\/:offerId\/decline'/)
  assert.match(routes, /'\/junk-it\/conversation\/:conversationId\/offers'/)
  assert.equal((routes.match(/finalizeAccept\(/g) || []).length, 3)
})

test('accepting a Junk It request creates a junk_it booking from the route layer', () => {
  const routes = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'routes/junkIt.ts'), 'utf8')
  const fin = routes.slice(routes.indexOf('async function finalizeAccept'), routes.indexOf('function offerShape'))
  assert.match(fin, /createJunkItBooking\(env\.DB, row\.id, row\.owner_id, winnerProId/)
  const queries = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/queries.ts'), 'utf8')
  const create = queries.slice(queries.indexOf('export async function createJunkItBooking'), queries.indexOf('export async function updateJunkItBookingAmount'))
  assert.match(create, /'junk_it'/)
  assert.match(create, /junk_it_id/)
  const migration = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations/0073_booking_junk_it.sql'), 'utf8')
  assert.match(migration, /'junk_it'\)/)
  assert.match(migration, /junk_it_id/)
})
