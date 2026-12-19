// Realtor contact, server side (Dec 17). GET /realtors/:id must not
// send the real public_email / public_phone / website to a guest or a
// disallowed viewer — hiding them in the website UI while the JSON
// still carries them would be the same lie in a new place. The legacy
// `contact` string (signup fills it with the login email) is never
// published, masked or otherwise. Run against the real realtors
// router on a sqlite-backed D1 shim, like realtorVerified.test.ts.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { realtorsRouter } from './routes/realtors'

const FUTURE = '2099-01-01T00:00:00.000Z'
const PHONE = '(401) 555-0142'
const EMAIL = 'hello@acme-example.com'
const SITE = 'https://acme-example.com'
const LEGACY = 'login-secret@example.com'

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
      deleted_at TEXT, created_at TEXT, updated_at TEXT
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
      languages TEXT, deals_closed_before INTEGER,
      verified_status TEXT NOT NULL DEFAULT 'none',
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
      requested_at TEXT, note TEXT, status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT, updated_at TEXT, reminder_sent_at TEXT,
      interest TEXT, listing_id TEXT
    );
    CREATE TABLE profile_views (
      id TEXT PRIMARY KEY, profile_user_id TEXT NOT NULL,
      viewer_ip_hash TEXT, created_at TEXT
    );
    CREATE TABLE transactions (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, client_id TEXT,
      property_address TEXT, side TEXT, title TEXT, sale_price_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'active', created_at TEXT, updated_at TEXT
    );
  `)
  return { sqlite, db: d1(sqlite) }
}

async function actor(sqlite: DatabaseSync, id: string, role: string, status = 'active') {
  const token = 'tok_' + id
  sqlite.prepare(
    'INSERT INTO users (id, role, email, full_name, status) VALUES (?, ?, ?, ?, ?)',
  ).run(id, role, id + '@example.com', 'Name ' + id, status)
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
  ).run('sess_' + id, id, await hashToken(token), FUTURE)
  return token
}

function listed(sqlite: DatabaseSync, id: string, fields: Record<string, unknown>) {
  sqlite.prepare(
    `INSERT INTO realtor_profiles
       (user_id, headline, brokerage, areas_served, visibility, contact,
        public_email, public_phone, website, show_phone)
     VALUES (?, 'Kept headline', 'Acme Realty', '["Providence, RI"]', 'live', ?, ?, ?, ?, ?)`,
  ).run(
    id, LEGACY,
    (fields.public_email ?? null) as any,
    (fields.public_phone ?? null) as any,
    (fields.website ?? null) as any,
    (fields.show_phone ?? null) as any,
  )
  sqlite.prepare(
    'INSERT INTO subscriptions (id, user_id, plan, status, current_period_end) VALUES (?, ?, ?, ?, ?)',
  ).run('sub_' + id, id, 'realtor_yearly', 'active', FUTURE)
}

async function world() {
  const { sqlite, db } = openDb()
  const tokens: Record<string, string> = {}
  for (const [id, role] of [
    ['v-homeowner', 'homeowner'], ['v-pro', 'pro'], ['v-realtor', 'realtor'],
    ['v-admin', 'admin'], ['v-rep', 'representative'], ['v-mystery', 'mystery'],
  ] as const) tokens[id] = await actor(sqlite, id, role)
  tokens['v-suspended'] = await actor(sqlite, 'v-suspended', 'homeowner', 'suspended')
  for (const id of ['syn-contact', 'syn-none', 'syn-hidden', 'syn-phone-hidden', 'syn-site-only']) {
    tokens[id] = await actor(sqlite, id, 'realtor')
  }
  listed(sqlite, 'syn-contact', { public_email: EMAIL, public_phone: PHONE, website: SITE, show_phone: 1 })
  listed(sqlite, 'syn-none', {})
  listed(sqlite, 'syn-hidden', { public_email: EMAIL, public_phone: PHONE, website: '', show_phone: 0 })
  listed(sqlite, 'syn-phone-hidden', { public_phone: PHONE, show_phone: 0 })
  listed(sqlite, 'syn-site-only', {})
  return { sqlite, tokens, env: { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' } }
}

async function hit(path: string, token: string | null, env: object, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', 'Bearer ' + token)
  headers.set('CF-Connecting-IP', '10.0.0.9')
  return realtorsRouter.request(path, { ...init, headers }, env as any)
}

async function profile(w: Awaited<ReturnType<typeof world>>, id: string, token: string | null) {
  const res = await hit('/realtors/' + id, token, w.env)
  assert.equal(res.status, 200)
  const text = await res.text()
  return { text, body: JSON.parse(text) as any }
}

function assertNoRealFields(text: string, label: string) {
  for (const secret of [PHONE, EMAIL, SITE, 'acme-example.com', LEGACY, '•']) {
    assert.ok(!text.includes(secret), label + ' must not receive ' + secret)
  }
}

test('guest: real contact exists, JSON carries none of it, lock flags only', async () => {
  const w = await world()
  const { text, body } = await profile(w, 'syn-contact', null)
  assertNoRealFields(text, 'guest')
  assert.deepEqual(
    [body.realtor.phone, body.realtor.email, body.realtor.website, body.realtor.contact],
    [null, null, null, ''],
  )
  assert.equal(body.realtor.contact_locked, true)
  assert.equal(body.realtor.has_contact, true)
  assert.equal(body.realtor.profile_verified, true)
  assert.equal('verified' in body.realtor, false)
  // An invalid session is a guest, not a door.
  const bad = await profile(w, 'syn-contact', 'not-a-real-session')
  assertNoRealFields(bad.text, 'invalid session')
  assert.equal(bad.body.realtor.contact_locked, true)
})

test('every allowed signed-in role and the owner see the real fields', async () => {
  const w = await world()
  for (const id of ['v-homeowner', 'v-pro', 'v-realtor', 'v-admin', 'v-rep', 'syn-contact']) {
    const { text, body } = await profile(w, 'syn-contact', w.tokens[id])
    assert.equal(body.realtor.phone, PHONE, id)
    assert.equal(body.realtor.email, EMAIL, id)
    assert.equal(body.realtor.website, SITE, id)
    assert.equal(body.realtor.contact, '', id + ' never gets the legacy string')
    assert.equal(body.realtor.contact_locked, false, id)
    assert.equal(body.realtor.has_contact, true, id)
    assert.ok(!text.includes(LEGACY), id)
  }
})

test('unknown and suspended viewers are disallowed, fields withheld', async () => {
  const w = await world()
  for (const id of ['v-mystery', 'v-suspended']) {
    const { text, body } = await profile(w, 'syn-contact', w.tokens[id])
    assertNoRealFields(text, id)
    assert.deepEqual([body.realtor.phone, body.realtor.email, body.realtor.website], [null, null, null])
    assert.equal(body.realtor.contact_locked, true)
    assert.equal(body.realtor.has_contact, true)
  }
})

test('no public contact (legacy login email only) means no lock, no card data', async () => {
  const w = await world()
  for (const token of [null, w.tokens['v-homeowner'], w.tokens['syn-none']]) {
    const { text, body } = await profile(w, 'syn-none', token)
    assertNoRealFields(text, 'no contact')
    assert.deepEqual(
      [body.realtor.phone, body.realtor.email, body.realtor.website, body.realtor.contact],
      [null, null, null, ''],
    )
    assert.equal(body.realtor.contact_locked, false)
    assert.equal(body.realtor.has_contact, false)
  }
})

test('hidden phone stays hidden; a hidden phone alone is no contact', async () => {
  const w = await world()
  const seen = await profile(w, 'syn-hidden', w.tokens['v-homeowner'])
  assert.equal(seen.body.realtor.phone, null)
  assert.equal(seen.body.realtor.email, EMAIL)
  assert.ok(!seen.text.includes(PHONE))
  assert.equal(seen.body.realtor.has_contact, true)
  const guest = await profile(w, 'syn-hidden', null)
  assertNoRealFields(guest.text, 'guest hidden phone')
  assert.equal(guest.body.realtor.contact_locked, true)

  for (const token of [null, w.tokens['v-homeowner']]) {
    const only = await profile(w, 'syn-phone-hidden', token)
    assertNoRealFields(only.text, 'hidden phone alone')
    assert.equal(only.body.realtor.contact_locked, false)
    assert.equal(only.body.realtor.has_contact, false)
  }
})

test('site-only editor save: app fields land, legacy untouched, doors follow', async () => {
  const w = await world()
  const save = (body: object) => hit('/me/realtor-profile', w.tokens['syn-site-only'], w.env, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  let res = await save({ public_email: EMAIL, public_phone: PHONE, website: SITE, show_phone: false })
  assert.equal(res.status, 200)
  let row = w.sqlite.prepare('SELECT * FROM realtor_profiles WHERE user_id = ?').get('syn-site-only') as any
  assert.deepEqual(
    [row.public_email, row.public_phone, row.website, row.show_phone, row.contact],
    [EMAIL, PHONE, SITE, 0, LEGACY],
  )
  let seen = await profile(w, 'syn-site-only', w.tokens['v-homeowner'])
  assert.equal(seen.body.realtor.phone, null, 'show_phone off wins')
  assert.equal(seen.body.realtor.email, EMAIL)

  res = await save({ public_email: EMAIL, public_phone: PHONE, website: SITE, show_phone: true })
  assert.equal(res.status, 200)
  seen = await profile(w, 'syn-site-only', w.tokens['v-homeowner'])
  assert.equal(seen.body.realtor.phone, PHONE)
  const guest = await profile(w, 'syn-site-only', null)
  assertNoRealFields(guest.text, 'guest after editor save')
  assert.equal(guest.body.realtor.contact_locked, true)

  res = await save({ public_email: '', public_phone: '', website: '', show_phone: true })
  assert.equal(res.status, 200)
  row = w.sqlite.prepare('SELECT * FROM realtor_profiles WHERE user_id = ?').get('syn-site-only') as any
  assert.equal(row.contact, LEGACY, 'clearing public fields never touches the legacy string')
  const cleared = await profile(w, 'syn-site-only', null)
  assert.equal(cleared.body.realtor.has_contact, false)
  assert.equal(cleared.body.realtor.contact_locked, false)
})
