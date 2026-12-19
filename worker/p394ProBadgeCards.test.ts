// p394: earned Pro badge on Pro search/Explore cards. Route-level:
// GET /directory/pros (the one list the app uses for Search and
// Explore) carries the exact p388 pro_badge object, computed from the
// jobs_completed / avg_rating / rating_count its single query already
// selected -- proven by counting D1 prepares: the same total for 1 Pro
// as for 30, so there is no per-card query. Only completed bookings
// count, no reviews means no badge, nothing rounds up.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { prosRouter } from './routes/pros'

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, role TEXT, email TEXT, full_name TEXT, phone TEXT,
      lat REAL, lng REAL, status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT,
      service_area_zip TEXT, bio TEXT, avg_rating REAL, rating_count INTEGER,
      logo_key TEXT, banner_key TEXT, verified_status TEXT, verified_tier INTEGER,
      years_in_business INTEGER, visibility TEXT, created_at TEXT
    );
    CREATE TABLE subscriptions (user_id TEXT, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
    CREATE TABLE profile_photos (pro_id TEXT, key TEXT, sort INTEGER, created_at TEXT);
    CREATE TABLE media (key TEXT, mime TEXT);
    CREATE TABLE bookings (pro_id TEXT, status TEXT);
    CREATE TABLE services (
      id TEXT, name TEXT, category_group TEXT, icon TEXT,
      requires_verification INTEGER, status TEXT, created_by TEXT,
      sort INTEGER, created_at TEXT
    );
    INSERT INTO services (id, name, status, sort) VALUES ('s1', 'Plumbing', 'approved', 1);
  `)
  const queries: string[] = []
  const db = {
    prepare(sql: string) {
      queries.push(sql)
      const bound = (args: SQLInputValue[]) => ({
        sql,
        args,
        async run() {
          const res = sqlite.prepare(sql).run(...args)
          return { meta: { changes: Number(res.changes ?? 0) } }
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...args) }
        },
      })
      return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
    },
  }
  return { sqlite, db, queries }
}

const ctx = { waitUntil() {}, passThroughOnException() {} }

function seedPro(
  sqlite: DatabaseSync, id: string,
  opts: { completed?: number; otherBookings?: number; rating?: number; reviews?: number } = {},
) {
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, lat, lng, status)
     VALUES (?, 'pro', ?, ?, 41.83, -71.4, 'active')`,
  ).run(id, id + '@example.com', 'Name ' + id)
  sqlite.prepare(
    `INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip,
       avg_rating, rating_count, visibility, created_at)
     VALUES (?, ?, '["Plumbing"]', '02908', ?, ?, 'live', '2026-12-15')`,
  ).run(id, 'Business ' + id, opts.rating ?? 0, opts.reviews ?? 0)
  const booking = sqlite.prepare('INSERT INTO bookings (pro_id, status) VALUES (?, ?)')
  for (let i = 0; i < (opts.completed ?? 0); i++) booking.run(id, 'completed')
  for (let i = 0; i < (opts.otherBookings ?? 0); i++) booking.run(id, 'booked')
}

async function directory(db: any, path = '/directory/pros') {
  const original = globalThis.fetch
  globalThis.fetch = (async () => Response.json({
    places: [{ latitude: '41.8300', longitude: '-71.4000', 'place name': 'X', 'state abbreviation': 'RI' }],
  })) as typeof fetch
  try {
    const res = await prosRouter.request(
      path, {}, { DB: db, WORKER_ENV: 'local' } as any, ctx as any,
    )
    assert.equal(res.status, 200)
    return (await res.json()) as any
  } finally {
    globalThis.fetch = original
  }
}

test('p394 cards carry the exact p388 badge; only completed jobs count', async () => {
  const { sqlite, db } = openDb()
  seedPro(sqlite, 'silver', { completed: 3, rating: 4.5, reviews: 2 })
  seedPro(sqlite, 'gold', { completed: 10, rating: 4.7, reviews: 10 })
  seedPro(sqlite, 'top', { completed: 25, rating: 4.8, reviews: 25 })
  seedPro(sqlite, 'unreviewed', { completed: 30 })
  seedPro(sqlite, 'justshort', { completed: 3, rating: 4.496, reviews: 3 })
  // Booked-but-not-finished work never earns a badge.
  seedPro(sqlite, 'bookedonly', { completed: 2, otherBookings: 9, rating: 5, reviews: 2 })

  const body = await directory(db)
  const byId = new Map<string, any>(body.pros.map((p: any) => [p.id, p]))
  assert.deepEqual(byId.get('gold').pro_badge, {
    level: 'gold',
    next_level: 'top_pro',
    jobs_done: 10,
    rating: 4.7,
    review_count: 10,
    targets: {
      silver: { jobs: 3, rating: 4.5 },
      gold: { jobs: 10, rating: 4.7 },
      top_pro: { jobs: 25, rating: 4.8 },
    },
  })
  assert.equal(byId.get('silver').pro_badge.level, 'silver')
  assert.equal(byId.get('top').pro_badge.level, 'top_pro')
  assert.equal(byId.get('top').pro_badge.next_level, null)
  assert.equal(byId.get('unreviewed').pro_badge.level, 'none')
  assert.equal(byId.get('unreviewed').pro_badge.rating, null)
  assert.equal(byId.get('justshort').pro_badge.level, 'none')
  assert.equal(byId.get('bookedonly').pro_badge.level, 'none')
  assert.equal(byId.get('bookedonly').pro_badge.jobs_done, 2)
  // The badge always agrees with the numbers already on the card.
  for (const p of body.pros) {
    assert.equal(p.pro_badge.jobs_done, p.jobs_completed, p.id)
    assert.equal(p.pro_badge.review_count, p.rating_count, p.id)
  }
})

test('p394 name search cards carry the badge too', async () => {
  const { sqlite, db } = openDb()
  seedPro(sqlite, 'goldsearch', { completed: 12, rating: 4.9, reviews: 8 })
  const body = await directory(db, '/directory/pros?q=goldsearch')
  assert.equal(body.pros.length, 1)
  assert.equal(body.pros[0].pro_badge.level, 'gold')
})

test('p394 smoothness: query count does not grow with the cards', async () => {
  const one = openDb()
  seedPro(one.sqlite, 'only', { completed: 25, rating: 4.9, reviews: 20 })
  const oneBody = await directory(one.db)
  assert.equal(oneBody.pros.length, 1)

  const many = openDb()
  for (let i = 0; i < 30; i++) {
    seedPro(many.sqlite, 'pro' + i, { completed: 25, rating: 4.9, reviews: 20 })
  }
  const manyBody = await directory(many.db)
  assert.equal(manyBody.pros.length, 30)
  assert.equal(manyBody.pros.every((p: any) => p.pro_badge.level === 'top_pro'), true)
  // Same D1 prepares for 30 cards as for 1 (directory + service names):
  // the badge added no query at all, batched or per-card.
  assert.equal(many.queries.length, one.queries.length)
  assert.equal(one.queries.length, 2)
})
