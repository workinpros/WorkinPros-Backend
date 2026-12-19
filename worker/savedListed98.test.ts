// #98: saved lists carry a `listed` flag computed with the same gate
// that decides whether the public profile opens (directoryListedForPro
// for Pros, listedRealtorProfile for Realtors). Someone not currently
// listed (hidden, incomplete, or unpaid) keeps only the basics in a
// saved card — no bio, photo/logo, rating, areas, or brokerage. #88:
// the retired realtor `headline` is no longer sent by /saved-realtors.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { prosRouter } from './routes/pros'
import { realtorsRouter } from './routes/realtors'

const FUTURE = '2099-01-01T00:00:00.000Z'
const PAST = '2020-01-01T00:00:00.000Z'

function sqliteArgs(sql: string, args: SQLInputValue[]): SQLInputValue[] {
  const marks = sql.match(/\?/g) ?? []
  const nums = [...sql.matchAll(/\?(\d+)/g)].map((m) => m[1])
  if (marks.length === nums.length && nums.length > 0 && new Set(nums).size === 1 && args.length === 1) {
    return [{ [nums[0]]: args[0] } as unknown as SQLInputValue]
  }
  return args
}

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const boundStmt = (bound: SQLInputValue[]) => ({
        sql,
        args: bound,
        async run() {
          const res = sqlite.prepare(sql).run(...bound)
          return { meta: { changes: Number(res.changes ?? 0) } }
        },
        async first<T>() {
          return (sqlite.prepare(sql).get(...bound) as T | undefined) ?? null
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...bound) }
        },
      })
      return {
        ...boundStmt([]),
        bind(...args: SQLInputValue[]) {
          return boundStmt(sqliteArgs(sql, args))
        },
      }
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
      id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL,
      full_name TEXT, phone TEXT, avatar_key TEXT,
      status TEXT NOT NULL DEFAULT 'active', address TEXT,
      lat REAL, lng REAL,
      pro_signup_payment_required INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT, updated_at TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
      expires_at TEXT, created_at TEXT
    );
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, plan TEXT NOT NULL,
      stripe_customer_id TEXT, stripe_subscription_id TEXT, status TEXT NOT NULL,
      current_period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT, source TEXT, external_id TEXT
    );
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT,
      service_area_zip TEXT, bio TEXT, avg_rating REAL, rating_count INTEGER,
      logo_key TEXT, banner_key TEXT, verified_status TEXT, verified_tier INTEGER,
      years_in_business INTEGER, visibility TEXT, created_at TEXT
    );
    CREATE TABLE saved_pros (
      homeowner_id TEXT NOT NULL, pro_id TEXT NOT NULL, created_at TEXT
    );
    CREATE TABLE services (
      id TEXT, name TEXT, category_group TEXT, icon TEXT,
      requires_verification INTEGER, status TEXT, created_by TEXT,
      sort INTEGER, created_at TEXT
    );
    INSERT INTO services (id, name, status, sort) VALUES ('s1', 'Roofing', 'approved', 1);
    INSERT INTO services (id, name, status, sort) VALUES ('s2', 'Plumbing', 'approved', 2);
    INSERT INTO services (id, name, status, sort) VALUES ('s3', 'Electrical', 'approved', 3);
    CREATE TABLE lead_preferences (
      pro_id TEXT PRIMARY KEY, categories TEXT, max_distance_mi REAL,
      min_budget_cents INTEGER, min_rating REAL, updated_at TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, headline TEXT, brokerage TEXT, specialties TEXT,
      areas_served TEXT, areas_geo TEXT, years_experience REAL, photo_key TEXT,
      visibility TEXT NOT NULL DEFAULT 'live', bio TEXT,
      view_count INTEGER NOT NULL DEFAULT 0, banner_key TEXT, website TEXT,
      public_email TEXT, show_phone INTEGER, public_phone TEXT, contact TEXT,
      languages TEXT, verified_status TEXT NOT NULL DEFAULT 'none',
      created_at TEXT, updated_at TEXT
    , visibility_chosen_at TEXT);
    CREATE TABLE realtor_photos (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, key TEXT NOT NULL,
      caption TEXT, sort INTEGER NOT NULL DEFAULT 0, created_at TEXT
    );
    CREATE TABLE media (key TEXT PRIMARY KEY, mime TEXT);
    CREATE TABLE realtor_availability (
      realtor_id TEXT PRIMARY KEY, slots TEXT, updated_at TEXT
    );
    CREATE TABLE realtor_consult_requests (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, homeowner_id TEXT NOT NULL,
      requested_at TEXT NOT NULL, note TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT, updated_at TEXT,
      reminder_sent_at TEXT, interest TEXT, listing_id TEXT
    );
    CREATE TABLE profile_views (
      id TEXT PRIMARY KEY, profile_user_id TEXT NOT NULL,
      viewer_ip_hash TEXT, created_at TEXT
    );
    CREATE TABLE saved_realtors (
      homeowner_id TEXT NOT NULL, realtor_id TEXT NOT NULL, created_at TEXT
    );
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, client_id TEXT,
      property_address TEXT, side TEXT, title TEXT, sale_price_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'active', created_at TEXT, updated_at TEXT
    );
    CREATE TABLE pro_verifications (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, tier INTEGER, status TEXT,
      license_number TEXT, insurance_key TEXT, business_license_key TEXT,
      other_keys TEXT, notes TEXT, reviewer_id TEXT,
      submitted_at TEXT, reviewed_at TEXT
    );
  `)
  return { sqlite, db: d1(sqlite) }
}

async function actor(sqlite: DatabaseSync, id: string, role: string) {
  const token = 'tok_' + id
  sqlite.prepare(
    "INSERT INTO users (id, role, email, full_name, status) VALUES (?, ?, ?, ?, 'active')",
  ).run(id, role, id + '@example.com', 'Name ' + id)
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
  ).run('sess_' + id, id, await hashToken(token), FUTURE)
  return token
}

function sub(sqlite: DatabaseSync, userId: string, plan: string, status: string, periodEnd: string) {
  sqlite.prepare(
    'INSERT INTO subscriptions (id, user_id, plan, status, current_period_end) VALUES (?, ?, ?, ?, ?)',
  ).run('sub_' + userId, userId, plan, status, periodEnd)
}

function seedPros(sqlite: DatabaseSync) {
  const prof = sqlite.prepare(
    `INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, bio,
       avg_rating, rating_count, logo_key, visibility)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  prof.run('pro-listed', 'Harbor Roofing', '["Roofing"]', '02908', 'We fix roofs.', 4.5, 3, 'logo-listed.png', 'live')
  prof.run('pro-hidden', 'Hidden Plumbing', '["Plumbing"]', '02910', 'Secret bio', 5.0, 9, 'logo-hidden.png', 'hidden')
  prof.run('pro-unpaid', 'Unpaid Electric', '["Electrical"]', '02911', 'Unpaid bio', 4.0, 2, 'logo-unpaid.png', 'live')
  sub(sqlite, 'pro-listed', 'pro_monthly', 'active', FUTURE)
  sub(sqlite, 'pro-hidden', 'pro_monthly', 'active', FUTURE)
  sub(sqlite, 'pro-unpaid', 'pro_monthly', 'canceled', PAST)
  const save = sqlite.prepare('INSERT INTO saved_pros (homeowner_id, pro_id, created_at) VALUES (?, ?, ?)')
  save.run('owner-1', 'pro-listed', '2026-12-01T00:00:00.000Z')
  save.run('owner-1', 'pro-hidden', '2026-12-02T00:00:00.000Z')
  save.run('owner-1', 'pro-unpaid', '2026-12-03T00:00:00.000Z')
}

function seedRealtors(sqlite: DatabaseSync) {
  const prof = sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
  prof.run('realtor-listed', 'Top Realtor', 'Acme Realty', '["Providence, RI"]', 'listed.jpg', 'live')
  prof.run('realtor-hidden', 'Quiet Realtor', 'Hidden Realty', '["Cranston, RI"]', 'hidden.jpg', 'hidden')
  sub(sqlite, 'realtor-listed', 'realtor_yearly', 'active', FUTURE)
  sub(sqlite, 'realtor-hidden', 'realtor_yearly', 'active', FUTURE)
  const save = sqlite.prepare('INSERT INTO saved_realtors (homeowner_id, realtor_id, created_at) VALUES (?, ?, ?)')
  save.run('owner-1', 'realtor-listed', '2026-12-01T00:00:00.000Z')
  save.run('owner-1', 'realtor-hidden', '2026-12-02T00:00:00.000Z')
}

function envOf(db: ReturnType<typeof d1>) {
  // sk_test_ in a non-production env makes isLive() true, so the paid
  // half of the Pro gate applies in these tests like it does live.
  return {
    DB: db, WORKER_ENV: 'local', STRIPE_SECRET_KEY: 'sk_test_dummy',
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
  }
}

async function world() {
  const { sqlite, db } = openDb()
  const owner = await actor(sqlite, 'owner-1', 'homeowner')
  await actor(sqlite, 'pro-listed', 'pro')
  await actor(sqlite, 'pro-hidden', 'pro')
  await actor(sqlite, 'pro-unpaid', 'pro')
  await actor(sqlite, 'realtor-listed', 'realtor')
  await actor(sqlite, 'realtor-hidden', 'realtor')
  seedPros(sqlite)
  seedRealtors(sqlite)
  return { sqlite, db, env: envOf(db), owner }
}

async function hit(router: any, path: string, token: string, env: object) {
  const headers = new Headers()
  headers.set('Authorization', 'Bearer ' + token)
  headers.set('CF-Connecting-IP', '10.0.0.9')
  return router.request(path, { headers }, env as any)
}

test('saved pros: listed pro keeps the full card and listed=true', async () => {
  const w = await world()
  const res = await hit(prosRouter, '/saved-pros', w.owner, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  const row = (body.pros || []).find((p: any) => p.id === 'pro-listed')
  assert.ok(row, 'listed pro present')
  assert.equal(row.listed, true)
  assert.equal(row.bio, 'We fix roofs.')
  assert.equal(row.logo_key, 'logo-listed.png')
  assert.equal(row.service_area_zip, '02908')
  assert.equal(row.avg_rating, 4.5)
})

test('saved pros: hidden pro is listed=false with no bio, logo, rating, or ZIP', async () => {
  const w = await world()
  const res = await hit(prosRouter, '/saved-pros', w.owner, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  const row = (body.pros || []).find((p: any) => p.id === 'pro-hidden')
  assert.ok(row, 'hidden pro still in the saved list')
  assert.equal(row.listed, false)
  assert.equal(row.business_name, 'Hidden Plumbing')
  assert.deepEqual(row.categories, ['Plumbing'])
  assert.ok(row.saved_at)
  for (const k of ['bio', 'logo_key', 'avg_rating', 'rating_count', 'service_area_zip']) {
    assert.equal(k in row, false, k + ' must not ship for an unlisted pro')
  }
})

test('saved pros: lapsed pro is listed=false with no bio or logo', async () => {
  const w = await world()
  const res = await hit(prosRouter, '/saved-pros', w.owner, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  const row = (body.pros || []).find((p: any) => p.id === 'pro-unpaid')
  assert.ok(row, 'unpaid pro still in the saved list')
  assert.equal(row.listed, false)
  assert.equal('bio' in row, false)
  assert.equal('logo_key' in row, false)
})

test('saved realtors: listed realtor keeps the full card, listed=true, and no headline (#88)', async () => {
  const w = await world()
  const res = await hit(realtorsRouter, '/saved-realtors', w.owner, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  const row = (body.realtors || []).find((r: any) => r.id === 'realtor-listed')
  assert.ok(row, 'listed realtor present')
  assert.equal(row.listed, true)
  assert.equal(row.brokerage, 'Acme Realty')
  assert.deepEqual(row.areas_served, ['Providence, RI'])
  assert.equal(row.photo_key, 'listed.jpg')
  assert.equal(row.profile_verified, true)
  assert.equal('headline' in row, false, 'retired headline must not ship')
})

test('saved realtors: hidden realtor is listed=false with only id, name, saved_at', async () => {
  const w = await world()
  const res = await hit(realtorsRouter, '/saved-realtors', w.owner, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  const row = (body.realtors || []).find((r: any) => r.id === 'realtor-hidden')
  assert.ok(row, 'hidden realtor still in the saved list')
  assert.equal(row.listed, false)
  assert.equal(row.name, 'Name realtor-hidden')
  assert.ok(row.saved_at)
  for (const k of ['brokerage', 'areas_served', 'photo_key', 'years_experience', 'profile_verified', 'headline']) {
    assert.equal(k in row, false, k + ' must not ship for an unlisted realtor')
  }
})
