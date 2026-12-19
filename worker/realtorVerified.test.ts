// Realtor "Profile verified" (p230): the badge means the account setup
// is complete — brokerage + at least one real service area — the same
// bar that already decides public listing (Gabriel, Dec 7). These tests
// run the real realtors router against a sqlite-backed D1 shim and prove
// the computed `profile_verified` flag reaches: the directory, the public
// profile, the realtor's own profile (true when complete, false when
// not), and saved realtors. No license field is involved anywhere.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { realtorsRouter } from './routes/realtors'

const FUTURE = '2099-01-01T00:00:00.000Z'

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
        // Real D1 also allows run/first/all on the unbound statement
        // (listDirectoryRealtors uses prepare(...).all() directly).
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
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, headline TEXT, brokerage TEXT, specialties TEXT,
      areas_served TEXT, areas_geo TEXT, years_experience REAL, photo_key TEXT,
      visibility TEXT NOT NULL DEFAULT 'live', bio TEXT,
      view_count INTEGER NOT NULL DEFAULT 0, banner_key TEXT, website TEXT,
      public_email TEXT, show_phone INTEGER, public_phone TEXT, contact TEXT,
      languages TEXT, verified_status TEXT NOT NULL DEFAULT 'none',
      created_at TEXT, updated_at TEXT
    , visibility_chosen_at TEXT);
    CREATE TABLE realtor_listings (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, title TEXT NOT NULL,
      subtitle TEXT, price_label TEXT, beds REAL, baths REAL, sqft INTEGER,
      status TEXT NOT NULL DEFAULT 'active', blurb TEXT, cover_key TEXT,
      sort INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE realtor_listing_photos (
      id TEXT PRIMARY KEY, listing_id TEXT NOT NULL, key TEXT NOT NULL,
      sort INTEGER NOT NULL DEFAULT 0, created_at TEXT
    );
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

function seedWorld(sqlite: DatabaseSync) {
  // Complete setup: brokerage + a real service area, live, paying.
  sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility)
     VALUES ('realtor-full', 'RI Realtor', 'Acme Realty', '["Providence, RI"]', 'full.jpg', 'live')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end)
     VALUES ('sub-full', 'realtor-full', 'realtor_yearly', 'active', '${FUTURE}')`,
  ).run()
  // Incomplete setup: no brokerage, no service areas yet.
  sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility)
     VALUES ('realtor-bare', 'New Realtor', '', '[]', NULL, 'live')`,
  ).run()
  sqlite.prepare(
    'INSERT INTO saved_realtors (homeowner_id, realtor_id) VALUES (\'owner-1\', \'realtor-full\')',
  ).run()
}

function envOf(db: ReturnType<typeof d1>) {
  return { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
}

async function world() {
  const { sqlite, db } = openDb()
  const owner = await actor(sqlite, 'owner-1', 'homeowner')
  const full = await actor(sqlite, 'realtor-full', 'realtor')
  const bare = await actor(sqlite, 'realtor-bare', 'realtor')
  seedWorld(sqlite)
  return { sqlite, db, env: envOf(db), owner, full, bare }
}

async function hit(path: string, token: string | null, env: object) {
  const headers = new Headers()
  if (token) headers.set('Authorization', 'Bearer ' + token)
  headers.set('CF-Connecting-IP', '10.0.0.9')
  return realtorsRouter.request(path, { headers }, env as any)
}

test('directory: a setup-complete realtor carries profile_verified=true', async () => {
  const w = await world()
  const res = await hit('/directory/realtors', null, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  const row = (body.realtors || []).find((r: any) => r.id === 'realtor-full')
  assert.ok(row, 'complete realtor is listed')
  assert.equal(row.profile_verified, true)
})

test('public profile: profile_verified=true rides the realtor payload', async () => {
  const w = await world()
  const res = await hit('/realtors/realtor-full', null, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  assert.equal(body.realtor.profile_verified, true)
})

test('own profile: verified follows setup completeness', async () => {
  const w = await world()
  const fullRes = await hit('/me/realtor-profile', w.full, w.env)
  assert.equal(fullRes.status, 200)
  assert.equal(((await fullRes.json()) as any).profile.profile_verified, true)

  const bareRes = await hit('/me/realtor-profile', w.bare, w.env)
  assert.equal(bareRes.status, 200)
  assert.equal(((await bareRes.json()) as any).profile.profile_verified, false)
})

test('saved realtors: the saved complete realtor carries profile_verified=true', async () => {
  const w = await world()
  const res = await hit('/saved-realtors', w.owner, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  assert.equal((body.realtors || []).length, 1)
  assert.equal(body.realtors[0].profile_verified, true)
})

test('collision guard: no realtor payload carries a bare `verified` key', async () => {
  // The pre-p231 website frontend lights its removed license-worded badge
  // ("Verified realtor") from a bare `verified` boolean on these payloads.
  // The renamed `profile_verified` field is invisible to that code, so the
  // production worker can ship it before the website is updated.
  const w = await world()
  const dir = (await (await hit('/directory/realtors', null, w.env)).json()) as any
  const row = (dir.realtors || []).find((r: any) => r.id === 'realtor-full')
  assert.ok(row, 'complete realtor is listed')
  assert.equal('verified' in row, false)
  assert.equal(row.profile_verified, true)

  const pub = (await (await hit('/realtors/realtor-full', null, w.env)).json()) as any
  assert.equal('verified' in pub.realtor, false)
  assert.equal(pub.realtor.profile_verified, true)

  const own = (await (await hit('/me/realtor-profile', w.full, w.env)).json()) as any
  assert.equal('verified' in own.profile, false)
  assert.equal(own.profile.profile_verified, true)

  const saved = (await (await hit('/saved-realtors', w.owner, w.env)).json()) as any
  assert.equal('verified' in saved.realtors[0], false)
  assert.equal(saved.realtors[0].profile_verified, true)
})
