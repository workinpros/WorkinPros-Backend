// Search cluster (audit #90, #91, #92, #99, #104): category keys treat
// '&' and 'and' as one word; a fake ZIP fails fast; published reviews
// page; directory radius gates compare raw distance and junk centers
// are not centers.
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { countPublishedReviewsForPro, listPublishedReviewsForPro } from './db/queries'
import { distanceMiles, lookupZipPlace } from './services/geocode'
import { categoryMatchKey, directoryCategoryNames, resolveMatchCategories } from './services/leadCategories'
import { canonicalizeCategories, normalizeCategoryKey } from './services/serviceCategories'
import { prosRouter } from './routes/pros'
import { realtorsRouter } from './routes/realtors'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          const stmt = sqlite.prepare(sql)
          return {
            async run() { const r = stmt.run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null },
            async all() { return { results: stmt.all(...args) } },
          }
        },
      }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      return stmts.map((st) => { const r = sqlite.prepare(st.sql).run(...st.args); return { meta: { changes: Number(r.changes ?? 0) } } })
    },
  } as any
}

// ── #90: one word, two spellings ─────────────────────────────────────
test('#90: category keys fold & and and together', () => {
  assert.equal(categoryMatchKey('Packing & Unpacking'), categoryMatchKey('Packing and Unpacking'))
  assert.equal(normalizeCategoryKey('Packing & Unpacking'), normalizeCategoryKey('Packing and Unpacking'))
  // …without mangling words that merely contain the letters.
  assert.equal(categoryMatchKey('Landscaping'), 'landscaping')
  assert.equal(categoryMatchKey('Blinds & shades'), 'blinds and shades')
})

test('#90: directory names cover both stored spellings + the exact-service parent', () => {
  const names = directoryCategoryNames('Packing and Unpacking')
  assert.ok(names.includes('packing and unpacking'))
  assert.ok(names.includes('packing & unpacking'))
  // The exact→parent walk still resolves when the exact name carries '&'.
  assert.ok(directoryCategoryNames('Water heater installation & repair').includes('plumbing'))
  assert.ok(directoryCategoryNames('Water heater installation and repair').includes('plumbing'))
})

test('#90: canonicalize + lead matching agree across spellings', () => {
  assert.deepEqual(canonicalizeCategories(['Packing and Unpacking'], ['Packing & Unpacking']), ['Packing & Unpacking'])
  const matched = resolveMatchCategories(
    { categories: JSON.stringify(['Plumbing']) },
    { categories: JSON.stringify(['Plumbing']) },
  )
  assert.ok(matched.includes('water heater installation and repair'))
})

// ── #92: a fake ZIP is a fast no ─────────────────────────────────────
test('#92: Zippopotam 404 answers null without walking the geocode chain', async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: any) => {
    calls.push(String(input))
    return { ok: false, status: 404, json: async () => ({}) } as any
  }) as typeof fetch
  try {
    const out = await lookupZipPlace({} as any, '00000')
    assert.equal(out, null)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].includes('api.zippopotam.us'))
  } finally {
    globalThis.fetch = original
  }
})

test('#92: a real ZIP still resolves through Zippopotam', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ places: [{ latitude: '41.824', longitude: '-71.413', 'place name': 'Providence', 'state abbreviation': 'RI' }] }),
  })) as unknown as typeof fetch
  try {
    const out = await lookupZipPlace({} as any, '02908')
    assert.equal(out?.city, 'Providence')
    assert.equal(out?.region, 'RI')
  } finally {
    globalThis.fetch = original
  }
})

// ── #99: reviews page past 100 ───────────────────────────────────────
test('#99: published reviews page with limit/offset and count in full', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE reviews (id TEXT PRIMARY KEY, target_id TEXT, author_id TEXT, booking_id TEXT,
      direction TEXT, is_published INTEGER, rating INTEGER, comment TEXT, published_at TEXT,
      rating_quality INTEGER, rating_communication INTEGER, rating_timeliness INTEGER, rating_value INTEGER);
    CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT);
    CREATE TABLE bookings (id TEXT PRIMARY KEY, project_id TEXT, quick_job_id TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, description TEXT);
  `)
  const db = d1(sqlite)
  for (let i = 1; i <= 5; i++) {
    sqlite.prepare(`INSERT INTO reviews (id, target_id, author_id, booking_id, direction, is_published, rating, comment, published_at)
      VALUES (?, 'pro-1', 'owner-1', NULL, 'hw_to_pro', 1, 5, ?, ?)`)
      .run('r' + i, 'job ' + i, '2026-12-0' + i + 'T00:00:00.000Z')
  }
  sqlite.prepare(`INSERT INTO reviews (id, target_id, author_id, booking_id, direction, is_published, rating, comment, published_at)
    VALUES ('rX', 'pro-1', 'owner-1', NULL, 'hw_to_pro', 0, 1, 'draft', '2026-12-09T00:00:00.000Z')`).run()
  assert.equal(await countPublishedReviewsForPro(db, 'pro-1'), 5)
  assert.equal((await listPublishedReviewsForPro(db, 'pro-1', { limit: 2, offset: 0 })).length, 2)
  assert.equal((await listPublishedReviewsForPro(db, 'pro-1', { limit: 2, offset: 4 })).length, 1)
  assert.equal((await listPublishedReviewsForPro(db, 'pro-1')).length, 5)
})

// ── #104: raw-distance radius + real centers only ────────────────────
const AREA = { lat: 41.0, lng: -71.0 }
const TRAP_CENTER = { lat: 41.0 + 0.36225, lng: -71.0 } // ≈25.03 mi north

test('#104 precondition: the trap center really is in the rounding trap zone', () => {
  const raw = distanceMiles(AREA, TRAP_CENTER)
  assert.ok(raw > 25.0 && raw < 25.05, 'raw distance was ' + raw)
  assert.equal(Math.round(raw * 10) / 10, 25)
})

function realtorDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT, email TEXT, status TEXT);
    CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, headline TEXT, brokerage TEXT, specialties TEXT,
      areas_served TEXT, areas_geo TEXT, years_experience INTEGER, photo_key TEXT, view_count INTEGER,
      visibility TEXT, created_at TEXT, visibility_chosen_at TEXT);
    CREATE TABLE subscriptions (user_id TEXT, status TEXT, current_period_end TEXT, stripe_subscription_id TEXT, source TEXT, external_id TEXT);
  `)
  sqlite.prepare(`INSERT INTO users (id, full_name, email, status) VALUES ('r1', 'Rita Realtor', 'rita@gmail.com', 'active')`).run()
  sqlite.prepare(`INSERT INTO realtor_profiles (user_id, brokerage, areas_served, areas_geo, years_experience, visibility, created_at)
    VALUES ('r1', 'Smoke Realty', '["Providence, RI"]', ?, 5, 'live', '2026-01-01')`)
    .run(JSON.stringify([{ name: 'Providence, RI', lat: AREA.lat, lng: AREA.lng }]))
  sqlite.prepare(`INSERT INTO subscriptions (user_id, status, current_period_end, stripe_subscription_id, source)
    VALUES ('r1', 'active', '2099-01-01T00:00:00.000Z', 'sub_1Realtor104', 'stripe')`).run()
  return d1(sqlite)
}

test('#104: a Realtor 25.03 mi away is outside a 25 mi radius (raw compare)', async () => {
  const env = { DB: realtorDb(), WORKER_ENV: 'local' } as any
  const qs = `?lat=${TRAP_CENTER.lat}&lng=${TRAP_CENTER.lng}&radius_mi=25`
  const res = await realtorsRouter.request('/directory/realtors' + qs, {}, env)
  const body = (await res.json()) as any
  assert.equal(body.total, 0)
  const qs26 = `?lat=${TRAP_CENTER.lat}&lng=${TRAP_CENTER.lng}&radius_mi=26`
  const body26 = (await (await realtorsRouter.request('/directory/realtors' + qs26, {}, env)).json()) as any
  assert.equal(body26.total, 1)
  assert.equal(body26.realtors[0].distance_mi, 25) // display stays rounded
})

test('#104: a junk center is no center — the plain page answers instead', async () => {
  const env = { DB: realtorDb(), WORKER_ENV: 'local' } as any
  const body = (await (await realtorsRouter.request('/directory/realtors?lat=999999&lng=0', {}, env)).json()) as any
  assert.equal(body.total, null)
  assert.equal(body.realtors.length, 1)
})

function proDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, full_name TEXT, email TEXT, phone TEXT, status TEXT, lat REAL, lng REAL);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT, service_area_zip TEXT,
      bio TEXT, avg_rating REAL, rating_count INTEGER, logo_key TEXT, banner_key TEXT, verified_status TEXT,
      verified_tier INTEGER, years_in_business INTEGER, visibility TEXT, created_at TEXT);
    CREATE TABLE subscriptions (user_id TEXT, status TEXT, current_period_end TEXT, source TEXT, stripe_subscription_id TEXT, external_id TEXT);
    CREATE TABLE profile_photos (pro_id TEXT, key TEXT, sort INTEGER, created_at TEXT);
    CREATE TABLE media (key TEXT, mime TEXT);
    CREATE TABLE bookings (pro_id TEXT, status TEXT);
    CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT, status TEXT, sort INTEGER);
  `)
  sqlite.prepare(`INSERT INTO users (id, full_name, email, status, lat, lng) VALUES ('p1', 'Paul Pro', 'paul@gmail.com', 'active', ?, ?)`)
    .run(AREA.lat, AREA.lng)
  sqlite.prepare(`INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, avg_rating, rating_count, visibility, created_at)
    VALUES ('p1', 'Paul Pro Co', '["Plumbing"]', '02908', 5, 3, 'live', '2026-01-01')`).run()
  sqlite.prepare(`INSERT INTO subscriptions (user_id, status, current_period_end, stripe_subscription_id, source)
    VALUES ('p1', 'active', '2099-01-01T00:00:00.000Z', 'sub_1Pro104', 'stripe')`).run()
  return d1(sqlite)
}

test('#104: a Pro 25.03 mi away is outside a 25 mi radius (raw compare)', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    assert.ok(String(input).includes('api.zippopotam.us'))
    return {
      ok: true, status: 200,
      json: async () => ({ places: [{ latitude: String(AREA.lat), longitude: String(AREA.lng), 'place name': 'Providence', 'state abbreviation': 'RI' }] }),
    } as any
  }) as typeof fetch
  try {
    const env = { DB: proDb(), WORKER_ENV: 'local' } as any
    const qs = `?lat=${TRAP_CENTER.lat}&lng=${TRAP_CENTER.lng}&radius_mi=25`
    const body = (await (await prosRouter.request('/directory/pros' + qs, {}, env)).json()) as any
    assert.equal(body.total, 0)
    const qs26 = `?lat=${TRAP_CENTER.lat}&lng=${TRAP_CENTER.lng}&radius_mi=26`
    const body26 = (await (await prosRouter.request('/directory/pros' + qs26, {}, env)).json()) as any
    assert.equal(body26.total, 1)
    assert.equal(body26.pros[0].distance_mi, 25)
    const junk = (await (await prosRouter.request('/directory/pros?lat=999999&lng=0', {}, env)).json()) as any
    assert.equal(junk.total, null)
    assert.equal(junk.pros.length, 1)
  } finally {
    globalThis.fetch = original
  }
})
