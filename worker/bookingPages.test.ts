import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listBookingsForUser, listBookingsPage } from './db/queries'
import {
  decodeBookingCursor,
  encodeBookingCursor,
  parseBookingPageLimit,
} from './services/bookingPages'
import type { D1Database } from '@cloudflare/workers-types'

const root = path.dirname(fileURLToPath(import.meta.url))

function d1(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async all() {
              return { results: sqlite.prepare(sql).all(...args) }
            },
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null
            },
            async run() {
              const res = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(res.changes ?? 0) } }
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

type Row = { id: string; pro_id: string; homeowner_id: string; scheduled_at: string | null; created_at: string }

function compareRows(a: Row, b: Row): number {
  const aNull = a.scheduled_at == null ? 1 : 0
  const bNull = b.scheduled_at == null ? 1 : 0
  if (aNull !== bNull) return aNull - bNull
  if (aNull === 0 && a.scheduled_at !== b.scheduled_at) return String(a.scheduled_at) < String(b.scheduled_at) ? -1 : 1
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function seed() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT, avatar_key TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT, category TEXT, address TEXT, description TEXT);
    CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, category TEXT, address TEXT, description TEXT);
    CREATE TABLE junk_it_requests (id TEXT PRIMARY KEY, description TEXT, address TEXT);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT);
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY,
      pro_id TEXT NOT NULL,
      homeowner_id TEXT NOT NULL,
      scheduled_at TEXT,
      created_at TEXT NOT NULL,
      status TEXT,
      project_id TEXT,
      quick_job_id TEXT,
      junk_it_id TEXT
    );
  `)
  const insertUser = sqlite.prepare('INSERT INTO users (id, full_name) VALUES (?, ?)')
  for (const id of ['h1', 'h2', 'p1', 'p2']) insertUser.run(id, id)
  const insert = sqlite.prepare(
    'INSERT INTO bookings (id, pro_id, homeowner_id, scheduled_at, created_at, status, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const mine: Row[] = []
  function add(row: Row) {
    mine.push(row)
    insert.run(row.id, row.pro_id, row.homeowner_id, row.scheduled_at, row.created_at, 'confirmed', 'proj-' + row.id)
  }
  add({ id: 'tie-b', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: '2026-06-01', created_at: '2026-01-01T00:00:00.000Z' })
  add({ id: 'tie-a', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: '2026-06-01', created_at: '2026-01-01T00:00:00.000Z' })
  add({ id: 'tie-c', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: '2026-06-01', created_at: '2026-01-01T00:00:00.000Z' })
  add({ id: 'same-new', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: '2026-06-01', created_at: '2026-02-01T00:00:00.000Z' })
  add({ id: 'same-old', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: '2026-06-01', created_at: '2026-01-15T00:00:00.000Z' })
  add({ id: 'pipe', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: '2026-07-01|noon', created_at: '2026-03-01T00:00:00.000Z' })
  add({ id: 'blank', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: '', created_at: '2026-04-01T00:00:00.000Z' })
  for (let i = 0; i < 210; i += 1) {
    add({
      id: `d-${String(i).padStart(3, '0')}`,
      pro_id: 'p1',
      homeowner_id: 'h1',
      scheduled_at: `2026-08-${String(i + 1).padStart(3, '0')}`,
      created_at: '2026-05-01T00:00:00.000Z',
    })
  }
  add({ id: 'u-new', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: null, created_at: '2026-09-02T00:00:00.000Z' })
  add({ id: 'u-old', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: null, created_at: '2026-09-01T00:00:00.000Z' })
  add({ id: 'u-tie-b', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: null, created_at: '2026-08-01T00:00:00.000Z' })
  add({ id: 'u-tie-a', pro_id: 'p1', homeowner_id: 'h1', scheduled_at: null, created_at: '2026-08-01T00:00:00.000Z' })
  insert.run('other', 'p2', 'h2', '2026-06-01', '2026-02-01T00:00:00.000Z', 'confirmed', 'proj-other')
  mine.sort(compareRows)
  return { db: d1(sqlite), mine }
}

test('booking cursors keep a date that contains a separator', () => {
  assert.equal(parseBookingPageLimit('200'), 200)
  assert.equal(parseBookingPageLimit('201'), null)
  assert.equal(parseBookingPageLimit('0'), null)
  assert.equal(parseBookingPageLimit('nope'), null)
  const cursor = encodeBookingCursor({ n: 0, s: '2026-07-01|noon', c: '2026-03-01T00:00:00.000Z', i: 'pipe' })
  assert.equal(cursor.includes('|'), false)
  assert.deepEqual(decodeBookingCursor(cursor), { n: 0, s: '2026-07-01|noon', c: '2026-03-01T00:00:00.000Z', i: 'pipe' })
  assert.equal(decodeBookingCursor('a|b'), null)
  assert.equal(decodeBookingCursor(''), null)
  assert.equal(decodeBookingCursor(encodeBookingCursor({ n: 1, s: null, c: '2026-09-02T00:00:00.000Z', i: 'u-new' }))?.n, 1)
})

test('paged bookings pass 200 rows without duplicates, gaps, or another account', async () => {
  const { db, mine } = seed()
  assert.ok(mine.length > 200)
  const seen: string[] = []
  let cursor: string | null = null
  let pages = 0
  do {
    const page = await listBookingsPage(db, 'p1', 'pro', 200, cursor ? decodeBookingCursor(cursor) : null)
    pages += 1
    assert.ok(page.rows.length > 0)
    assert.ok(page.rows.length <= 200)
    for (const row of page.rows) {
      assert.equal(row.pro_id, 'p1')
      assert.equal(seen.includes(row.id), false)
      seen.push(row.id)
    }
    if (pages === 1) assert.equal(typeof page.next, 'string')
    cursor = page.next
  } while (cursor)
  assert.deepEqual(seen, mine.map((row) => row.id))
  assert.deepEqual(seen.slice(0, 6), ['blank', 'same-new', 'same-old', 'tie-a', 'tie-b', 'tie-c'])
  assert.deepEqual(seen.slice(-4), ['u-new', 'u-old', 'u-tie-a', 'u-tie-b'])
  assert.equal(seen.includes('other'), false)
  assert.equal(seen.includes('pipe'), true)

  const plain = await listBookingsForUser(db, 'p1', 'pro')
  assert.equal(plain.length, mine.length)
  assert.deepEqual(plain.map((row) => row.id), seen)
  assert.equal(plain.some((row) => row.id === 'u-new'), true)
  assert.equal(plain.some((row) => row.pro_id !== 'p1'), false)
  assert.equal(plain[0].id, 'blank')
  assert.equal('next' in plain, false)

  const otherOwner = await listBookingsPage(db, 'h2', 'homeowner', 200, null)
  assert.deepEqual(otherOwner.rows.map((row) => row.id), ['other'])
  assert.equal(otherOwner.next, null)
})

test('a booking page rejects an invalid cursor at the route and leaves the unpaged call alone', () => {
  const route = readFileSync(path.join(root, 'routes/bookings.ts'), 'utf8')
  const handler = route.slice(route.indexOf("bookingsRouter.get('/bookings'"), route.indexOf("bookingsRouter.get('/pro/availability'"))
  assert.match(handler, /Invalid cursor\./)
  assert.match(handler, /Invalid limit\./)
  assert.match(handler, /if \(!hasCursor && !hasLimit\)/)
  assert.match(handler, /return c\.json\(\{ bookings: page\.rows, next: page\.next \}\)/)
  assert.doesNotMatch(handler, /page\.next \? \{ bookings: page\.rows, next: page\.next \}/)
  const queries = readFileSync(path.join(root, 'db/queries.ts'), 'utf8')
  const unpaged = queries.slice(queries.indexOf('export async function listBookingsForUser'), queries.indexOf('export async function updateBooking'))
  assert.match(unpaged, /listBookingsPage\(db, userId, role, 200, cursor\)/)
  assert.doesNotMatch(unpaged, /LIMIT 200/)
})
