// Location privacy (p370, Gabriel Dec 14: ZIP center): public directory
// payloads must never carry the street-level point stored on users.lat/lng
// (signup / PATCH /auth/me geocode the typed address, add-role copies it).
// Pros carry the center of their public service-area ZIP, or null when that
// ZIP cannot be resolved. Realtors have no public ZIP, so they carry the
// server-geocoded center of a city they serve, or null. A lead's exact
// project point stays behind the same gate as its street address, and the
// pro Quick Job feed carries no exact point (distance is filtered on the
// server). Owner payloads are unchanged.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { prosRouter } from './routes/pros'
import { realtorsRouter } from './routes/realtors'
import { quickJobsRouter } from './routes/quickjobs'
import { leadPrivacyViolations, shapeLeadForPro } from './services/leadPrivacy'

const FUTURE = '2099-01-01T00:00:00.000Z'
// A street point no centroid below can be confused with.
const STREET = { lat: 41.823456, lng: -71.414321 }

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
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
    async batch(statements: { sql: string; args: SQLInputValue[] }[]) {
      return statements.map((s) => {
        const res = sqlite.prepare(s.sql).run(...s.args)
        return { meta: { changes: Number(res.changes ?? 0) } }
      })
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, role TEXT, email TEXT, full_name TEXT, phone TEXT,
      address TEXT, lat REAL, lng REAL, status TEXT NOT NULL DEFAULT 'active',
      avatar_key TEXT, pro_signup_payment_required INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT, updated_at TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT,
      expires_at TEXT, created_at TEXT
    );
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT,
      service_area_zip TEXT, service_radius_mi INTEGER, bio TEXT,
      avg_rating REAL, rating_count INTEGER, logo_key TEXT, banner_key TEXT,
      verified_status TEXT, verified_tier INTEGER, years_in_business INTEGER,
      visibility TEXT, contact TEXT, certifications TEXT, license_no TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, headline TEXT, brokerage TEXT, specialties TEXT,
      areas_served TEXT, areas_geo TEXT, years_experience REAL, photo_key TEXT,
      visibility TEXT NOT NULL DEFAULT 'live', bio TEXT,
      view_count INTEGER NOT NULL DEFAULT 0, banner_key TEXT, website TEXT,
      public_email TEXT, show_phone INTEGER, public_phone TEXT, contact TEXT,
      languages TEXT, created_at TEXT, updated_at TEXT
    , visibility_chosen_at TEXT);
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT, status TEXT, current_period_end TEXT,
      source TEXT, external_id TEXT, stripe_subscription_id TEXT
    );
    CREATE TABLE profile_photos (pro_id TEXT, key TEXT, sort INTEGER, created_at TEXT);
    CREATE TABLE media (key TEXT, mime TEXT);
    CREATE TABLE bookings (pro_id TEXT, status TEXT);
    CREATE TABLE services (
      id TEXT, name TEXT, category_group TEXT, icon TEXT,
      requires_verification INTEGER, status TEXT, created_by TEXT,
      sort INTEGER, created_at TEXT
    );
    CREATE TABLE quick_jobs (
      id TEXT PRIMARY KEY, owner_id TEXT, category TEXT, description TEXT,
      photo_keys TEXT, preferred_date TEXT, address TEXT, lat REAL, lng REAL,
      status TEXT, created_at TEXT, updated_at TEXT
    );
    INSERT INTO services (id, name, status, sort) VALUES ('s1', 'Plumbing', 'approved', 1);
  `)
  return { sqlite, db: d1(sqlite) }
}

function envOf(db: ReturnType<typeof d1>) {
  return { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
}

const ctx = { waitUntil() {}, passThroughOnException() {} }

function seedPro(
  sqlite: DatabaseSync, id: string, zip: string,
  point: { lat: number; lng: number } | null = STREET,
) {
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, address, lat, lng, status)
     VALUES (?, 'pro', ?, ?, '1 Private Street', ?, ?, 'active')`,
  ).run(id, id + '@example.com', 'Name ' + id, point?.lat ?? null, point?.lng ?? null)
  sqlite.prepare(
    `INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip,
       avg_rating, rating_count, visibility, created_at)
     VALUES (?, ?, '["Plumbing"]', ?, 0, 0, 'live', '2026-12-14')`,
  ).run(id, 'Business ' + id, zip)
}

/** Zippopotam stand-in: known ZIP centers, 404 for anything else. */
async function withZipCenters<T>(
  centers: Record<string, { lat: string; lng: string }>,
  run: (calls: string[]) => Promise<T>,
): Promise<T> {
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    calls.push(url)
    const zip = url.match(/api\.zippopotam\.us\/us\/(\d{5})/)?.[1]
    const center = zip ? centers[zip] : undefined
    if (!center) return new Response('{}', { status: 404 })
    return Response.json({
      places: [{ latitude: center.lat, longitude: center.lng, 'place name': 'X', 'state abbreviation': 'RI' }],
    })
  }) as typeof fetch
  try {
    return await run(calls)
  } finally {
    globalThis.fetch = original
  }
}

test('directory pros: ZIP center, never the stored street point', async () => {
  const { sqlite, db } = openDb()
  seedPro(sqlite, 'pro-street', '02908')
  seedPro(sqlite, 'pro-same-zip', '02908', { lat: 40.1, lng: -70.1 })
  seedPro(sqlite, 'pro-zip4', '02860-1234')
  seedPro(sqlite, 'pro-no-coords', '02861', null)
  seedPro(sqlite, 'pro-unknown-zip', '99999')
  seedPro(sqlite, 'pro-junk-zip', 'ABCDE')

  const body = await withZipCenters({
    '02908': { lat: '41.8300', lng: '-71.4000' },
    '02860': { lat: '41.8800', lng: '-71.3800' },
    '02861': { lat: '41.8600', lng: '-71.3600' },
  }, async (calls) => {
    const res = await prosRouter.request('/directory/pros', {}, envOf(db) as any, ctx as any)
    assert.equal(res.status, 200)
    // One lookup per distinct resolvable ZIP, and junk never leaves the worker.
    const zipCalls = calls.filter((u) => u.includes('zippopotam'))
    assert.equal(zipCalls.filter((u) => u.includes('02908')).length, 1)
    assert.equal(calls.some((u) => u.includes('ABCDE')), false)
    return res.json() as Promise<any>
  })

  const byId = new Map<string, any>(body.pros.map((p: any) => [p.id, p]))
  assert.deepEqual(
    { lat: byId.get('pro-street').lat, lng: byId.get('pro-street').lng },
    { lat: 41.83, lng: -71.4 },
  )
  // Same public ZIP, same public point — two homes cannot be told apart.
  assert.deepEqual(
    { lat: byId.get('pro-same-zip').lat, lng: byId.get('pro-same-zip').lng },
    { lat: 41.83, lng: -71.4 },
  )
  assert.deepEqual(
    { lat: byId.get('pro-zip4').lat, lng: byId.get('pro-zip4').lng },
    { lat: 41.88, lng: -71.38 },
  )
  // Coords missing on the account: the ZIP center still places the pro.
  assert.deepEqual(
    { lat: byId.get('pro-no-coords').lat, lng: byId.get('pro-no-coords').lng },
    { lat: 41.86, lng: -71.36 },
  )
  // Unresolvable or junk ZIP: no point at all, never the street fallback.
  for (const id of ['pro-unknown-zip', 'pro-junk-zip']) {
    assert.equal(byId.get(id).lat, null, id)
    assert.equal(byId.get(id).lng, null, id)
    assert.equal(byId.get(id).service_area_zip.length >= 5, true, id + ' stays listed')
  }
  assert.equal(JSON.stringify(body).includes(String(STREET.lat)), false)
  assert.equal(JSON.stringify(body).includes('Private Street'), false)
})

test('directory pros: a ZIP lookup outage omits points, not pros', async () => {
  const { sqlite, db } = openDb()
  // A ZIP no other test resolves, so the success cache cannot mask this.
  seedPro(sqlite, 'pro-outage', '02862')
  const original = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('upstream down') }) as typeof fetch
  try {
    const res = await prosRouter.request('/directory/pros', {}, envOf(db) as any, ctx as any)
    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.equal(body.pros.length, 1)
    assert.equal(body.pros[0].lat, null)
    assert.equal(body.pros[0].lng, null)
  } finally {
    globalThis.fetch = original
  }
})

test('directory realtors: served-city center, never the stored street point', async () => {
  const { sqlite, db } = openDb()
  const seed = (id: string, areas: string[], geo: unknown) => {
    sqlite.prepare(
      `INSERT INTO users (id, role, email, full_name, address, lat, lng, status)
       VALUES (?, 'realtor', ?, ?, '1 Private Street', ?, ?, 'active')`,
    ).run(id, id + '@example.com', 'Name ' + id, STREET.lat, STREET.lng)
    sqlite.prepare(
      `INSERT INTO realtor_profiles (user_id, brokerage, areas_served, areas_geo, visibility, created_at)
       VALUES (?, 'Acme Realty', ?, ?, 'live', '2026-12-14')`,
    ).run(id, JSON.stringify(areas), geo == null ? null : JSON.stringify(geo))
    sqlite.prepare(
      `INSERT INTO subscriptions (id, user_id, status, current_period_end)
       VALUES (?, ?, 'active', ?)`,
    ).run('sub-' + id, id, FUTURE)
  }
  // Stored geo out of served order, plus a point for a city no longer served.
  seed('realtor-cities', ['Providence, RI', 'Boston, MA'], [
    { name: 'Boston, MA', lat: 42.36, lng: -71.06 },
    { name: 'Providence, RI', lat: 41.82, lng: -71.41 },
    { name: 'Chicago, IL', lat: 41.88, lng: -87.63 },
  ])
  seed('realtor-no-geo', ['Providence, RI'], null)
  seed('realtor-junk-geo', ['Providence, RI'], [
    { name: 'Providence, RI', lat: 999, lng: 'x' },
  ])

  const res = await realtorsRouter.request('/directory/realtors', {}, envOf(db) as any, ctx as any)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  const byId = new Map<string, any>(body.realtors.map((r: any) => [r.id, r]))

  // lat/lng is the first served city (what the website measures from);
  // areas_geo keeps every served city (what the app measures from).
  const cities = byId.get('realtor-cities')
  assert.deepEqual({ lat: cities.lat, lng: cities.lng }, { lat: 41.82, lng: -71.41 })
  assert.deepEqual(
    cities.areas_geo.map((g: any) => g.name).sort(),
    ['Boston, MA', 'Providence, RI'],
  )
  assert.equal(cities.profile_verified, true)
  assert.equal('verified' in cities, false)
  // No usable city point: null, never the home point, and still listed.
  for (const id of ['realtor-no-geo', 'realtor-junk-geo']) {
    assert.equal(byId.get(id).lat, null, id)
    assert.equal(byId.get(id).lng, null, id)
    assert.deepEqual(byId.get(id).areas_geo, [], id)
  }
  assert.equal(JSON.stringify(body).includes(String(STREET.lat)), false)
  assert.equal(JSON.stringify(body).includes('Private Street'), false)
})

test('leads: the exact project point is behind the street-address gate', () => {
  const raw = {
    id: 'p1', address: '1 Private Street, Providence, RI 02908',
    lat: STREET.lat, lng: STREET.lng, distance_mi: 3.2,
  }
  const before = shapeLeadForPro({ ...raw }, { revealExactLocation: false }) as any
  assert.equal(before.lat, null)
  assert.equal(before.lng, null)
  assert.equal(before.address, 'Near 02908')
  // #62: before engagement the distance is a range band, not the exact
  // server-measured number (the Pro controls the center it is measured
  // from). 3.2 mi bands up to 'within 5 mi'.
  assert.equal(before.distance_mi, 5)
  assert.equal(before.distance_band, 'within 5 mi')
  assert.deepEqual(leadPrivacyViolations(before), [])
  assert.deepEqual(
    leadPrivacyViolations({ ...raw, address: 'Near 02908', exact_address_revealed: false }),
    ['exact_coordinates_before_engagement'],
  )
  // After the pro quotes, the gated flow is unchanged.
  const after = shapeLeadForPro({ ...raw }, { revealExactLocation: true }) as any
  assert.equal(after.lat, STREET.lat)
  assert.equal(after.address, raw.address)
})

test('quick jobs: pro feed has no exact point, radius and owner view unchanged', async () => {
  const { sqlite, db } = openDb()
  seedPro(sqlite, 'pro-feed', '02908', { lat: 41.83, lng: -71.4 })
  sqlite.prepare("UPDATE pro_profiles SET service_radius_mi = 25 WHERE user_id = 'pro-feed'").run()
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, status)
     VALUES ('owner-1', 'homeowner', 'o@example.com', 'Owner', 'active')`,
  ).run()
  const job = (id: string, lat: number, lng: number) => sqlite.prepare(
    `INSERT INTO quick_jobs (id, owner_id, category, description, photo_keys,
       preferred_date, address, lat, lng, status, created_at)
     VALUES (?, 'owner-1', 'Plumbing', 'Fix it', '[]', '2026-12-20',
       '1 Private Street, Providence, RI 02908', ?, ?, 'open', '2026-12-14')`,
  ).run(id, lat, lng)
  job('job-near', STREET.lat, STREET.lng)
  job('job-far', 34.05, -118.24)

  const session = async (id: string) => {
    const token = 'tok_' + id
    sqlite.prepare(
      'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run('sess_' + id, id, await hashToken(token), FUTURE, '2026-12-14T00:00:00.000Z')
    return { Authorization: 'Bearer ' + token }
  }
  const proHeaders = await session('pro-feed')
  const ownerHeaders = await session('owner-1')

  const feed = await quickJobsRouter.request(
    '/quick-jobs', { headers: proHeaders }, envOf(db) as any, ctx as any,
  )
  assert.equal(feed.status, 200)
  const feedBody = await feed.json() as any
  assert.deepEqual(feedBody.quick_jobs, [], 'Dec 16: retired historical feed is closed')

  const mine = await quickJobsRouter.request(
    '/quick-jobs/mine', { headers: ownerHeaders }, envOf(db) as any, ctx as any,
  )
  assert.equal(mine.status, 200)
  const mineBody = await mine.json() as any
  const near = mineBody.quick_jobs.find((j: any) => j.id === 'job-near')
  assert.equal(near.lat, STREET.lat)
  assert.equal(near.lng, STREET.lng)
})
