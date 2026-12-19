// Deals closed (p243): a live COUNT of the realtor's closed Buy & Sell
// deals on the public profile and their own profile — the mirror of the
// Pro jobs-done number. Active/cancelled never count, another realtor's
// deals never count, and no client, address, or amount ever rides the
// payload. The directory (locked 3-line search cards) is untouched.
// Real router against a sqlite-backed D1 shim, same harness as p230.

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
      deals_closed_before INTEGER,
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

function deal(sqlite: DatabaseSync, id: string, realtorId: string, status: string) {
  sqlite.prepare(
    `INSERT INTO transactions (id, realtor_id, client_id, property_address, side, title, sale_price_cents, status)
     VALUES (?, ?, 'client-secret-1', '999 Secret Lane', 'buy', 'Secret deal', 987654321, ?)`,
  ).run(id, realtorId, status)
}

async function world() {
  const { sqlite, db } = openDb()
  const full = await actor(sqlite, 'realtor-full', 'realtor')
  const bare = await actor(sqlite, 'realtor-bare', 'realtor')
  await actor(sqlite, 'realtor-other', 'realtor')
  sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility)
     VALUES ('realtor-full', 'RI Realtor', 'Acme Realty', '["Providence, RI"]', 'full.jpg', 'live')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end)
     VALUES ('sub-full', 'realtor-full', 'realtor_yearly', 'active', '${FUTURE}')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility)
     VALUES ('realtor-bare', 'New Realtor', '', '[]', NULL, 'live')`,
  ).run()
  // 2 closed for full; active + cancelled must not count; neither may
  // another realtor's closed deal.
  deal(sqlite, 'tx-1', 'realtor-full', 'closed')
  deal(sqlite, 'tx-2', 'realtor-full', 'closed')
  deal(sqlite, 'tx-3', 'realtor-full', 'active')
  deal(sqlite, 'tx-4', 'realtor-full', 'cancelled')
  deal(sqlite, 'tx-5', 'realtor-other', 'closed')
  const env = { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
  return { sqlite, db, env, full, bare }
}

async function patchProfile(token: string, body: object, env: object) {
  return realtorsRouter.request('/me/realtor-profile', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, env as any)
}

async function hit(path: string, token: string | null, env: object) {
  const headers = new Headers()
  if (token) headers.set('Authorization', 'Bearer ' + token)
  headers.set('CF-Connecting-IP', '10.0.0.9')
  return realtorsRouter.request(path, { headers }, env as any)
}

test('p243 public profile: closed counted, active/cancelled/other realtor excluded', async () => {
  const w = await world()
  const res = await hit('/realtors/realtor-full', null, w.env)
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  assert.equal(body.realtor.deals_closed, 2)
  assert.equal('verified' in body.realtor, false)
})

test('p243 public payload is count-only: no client, address, or amount', async () => {
  const w = await world()
  const body = (await (await hit('/realtors/realtor-full', null, w.env)).json()) as any
  const wire = JSON.stringify(body)
  for (const secret of ['client-secret-1', 'Secret Lane', 'Secret deal', '987654321', 'sale_price', 'property_address', 'client_id', 'transactions']) {
    assert.equal(wire.includes(secret), false, secret + ' must never ride the public payload')
  }
})

test('p243 own profile: same live count, and 0 for a realtor with no closed deals', async () => {
  const w = await world()
  const full = (await (await hit('/me/realtor-profile', w.full, w.env)).json()) as any
  assert.equal(full.profile.deals_closed, 2)
  assert.equal('verified' in full.profile, false)
  const bare = (await (await hit('/me/realtor-profile', w.bare, w.env)).json()) as any
  assert.equal(bare.profile.deals_closed, 0)
})

test('p243 count is live: closing a deal moves it, cancelling a closed deal drops it', async () => {
  const w = await world()
  w.sqlite.prepare("UPDATE transactions SET status = 'closed' WHERE id = 'tx-3'").run()
  let body = (await (await hit('/realtors/realtor-full', null, w.env)).json()) as any
  assert.equal(body.realtor.deals_closed, 3)
  w.sqlite.prepare("UPDATE transactions SET status = 'cancelled' WHERE id = 'tx-1'").run()
  body = (await (await hit('/realtors/realtor-full', null, w.env)).json()) as any
  assert.equal(body.realtor.deals_closed, 2)
})

test('p243 directory untouched: locked search cards get no deals_closed', async () => {
  const w = await world()
  const dir = (await (await hit('/directory/realtors', null, w.env)).json()) as any
  const row = (dir.realtors || []).find((r: any) => r.id === 'realtor-full')
  assert.ok(row, 'complete realtor is listed')
  assert.equal('deals_closed' in row, false)
  assert.equal('verified' in row, false)
})

test('p245 typed career number adds to in-app closed, own + public', async () => {
  const w = await world()
  const res = await patchProfile(w.full, { deals_closed_before: 120 }, w.env)
  assert.equal(res.status, 200)
  const own = (await res.json()) as any
  assert.equal(own.profile.deals_closed_before, 120)
  assert.equal(own.profile.deals_closed, 122)
  const pub = (await (await hit('/realtors/realtor-full', null, w.env)).json()) as any
  assert.equal(pub.realtor.deals_closed, 122)
  assert.equal('deals_closed_before' in pub.realtor, false)
  // Closing another in-app deal moves the total on top of the typed number.
  w.sqlite.prepare("UPDATE transactions SET status = 'closed' WHERE id = 'tx-3'").run()
  const again = (await (await hit('/realtors/realtor-full', null, w.env)).json()) as any
  assert.equal(again.realtor.deals_closed, 123)
})

test('p245 validation: whole number 0..10000, null clears, absent preserves', async () => {
  const w = await world()
  for (const bad of [-1, 2.5, 10001, 'lots']) {
    const res = await patchProfile(w.full, { deals_closed_before: bad }, w.env)
    assert.equal(res.status, 400, String(bad))
  }
  assert.equal((await patchProfile(w.full, { deals_closed_before: 50 }, w.env)).status, 200)
  // A save that does not mention the field (e.g. the website) keeps it.
  assert.equal((await patchProfile(w.full, { headline: 'Still here' }, w.env)).status, 200)
  let own = (await (await hit('/me/realtor-profile', w.full, w.env)).json()) as any
  assert.equal(own.profile.deals_closed, 52)
  assert.equal((await patchProfile(w.full, { deals_closed_before: null }, w.env)).status, 200)
  own = (await (await hit('/me/realtor-profile', w.full, w.env)).json()) as any
  assert.equal(own.profile.deals_closed_before, null)
  assert.equal(own.profile.deals_closed, 2)
})
