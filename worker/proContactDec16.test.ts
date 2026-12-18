// Blurred-contact removal (Dec 16) — GET /pros/:id contact rules and
// the profile-save phone switch, run against the real pros router on a
// sqlite-backed D1 shim (same shape as insights.test.ts).
//
// Proves:
//  - owner, homeowner, and Realtor see only the real fields that exist
//    (none / one / all / legacy plain text);
//  - guest, other Pro, admin, and representative get empty fields —
//    never dots, never a real value anywhere in the JSON — and
//    contact_locked is true only when real public contact exists;
//  - a hidden phone (phone_public false) is not public contact at all;
//  - the website save shape (public_phone/public_email/website, no
//    phone switch) keeps an app-hidden phone hidden, while an explicit
//    phone_public still wins.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { prosRouter } from './routes/pros'

const FUTURE = '2099-01-01T00:00:00.000Z'
const BROWSER_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15'
const PHONE = '401-555-0142'
const EMAIL = 'hello@acme-example.com'
const SITE = 'acme-example.com'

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
    CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT, status TEXT, sort INTEGER);
    CREATE TABLE lead_preferences (
      pro_id TEXT PRIMARY KEY, categories TEXT, max_distance_mi INTEGER,
      min_budget_cents INTEGER, min_rating REAL, updated_at TEXT
    );
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT, bio TEXT,
      license_no TEXT, years_in_business REAL, avg_rating REAL, rating_count INTEGER,
      logo_key TEXT, banner_key TEXT, verified_status TEXT, verified_tier INTEGER,
      certifications TEXT, service_area_zip TEXT, service_radius_mi REAL,
      visibility TEXT, contact TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE profile_photos (
      id TEXT PRIMARY KEY, pro_id TEXT, key TEXT, caption TEXT, mime TEXT,
      sort INTEGER, created_at TEXT
    );
    CREATE TABLE media (key TEXT PRIMARY KEY, mime TEXT, owner_id TEXT);
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, project_id TEXT,
      quick_job_id TEXT, homeowner_id TEXT, pro_id TEXT, amount_cents INTEGER,
      scheduled_at TEXT, status TEXT NOT NULL DEFAULT 'confirmed',
      completed_at TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, description TEXT);
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, participant_a TEXT, participant_b TEXT,
      project_id TEXT, booking_id TEXT, last_message_at TEXT, created_at TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, conversation_id TEXT, sender_id TEXT, body TEXT,
      attachment_key TEXT, attachment_mime TEXT, attachment_name TEXT,
      read_at TEXT, created_at TEXT
    );
    CREATE TABLE reviews (
      id TEXT PRIMARY KEY, target_id TEXT, author_id TEXT, booking_id TEXT,
      direction TEXT, rating REAL, comment TEXT, is_published INTEGER,
      published_at TEXT, created_at TEXT,
      rating_quality REAL, rating_communication REAL, rating_timeliness REAL, rating_value REAL
    );
  `)
  sqlite.exec(readFileSync('worker/db/migrations/0097_insights.sql', 'utf8'))
  return { sqlite, db: d1(sqlite) }
}

async function actor(sqlite: DatabaseSync, id: string, role: string) {
  const token = 'tok_' + id
  sqlite.prepare(
    "INSERT INTO users (id, role, email, full_name, status) VALUES (?, ?, ?, ?, 'active')",
  ).run(id, role, id + '@example.com', 'Name ' + id)
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('sess_' + id, id, await hashToken(token), FUTURE, new Date().toISOString())
  return token
}

function envOf(db: ReturnType<typeof d1>) {
  return { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
}

function headers(token: string | null) {
  const h = new Headers()
  if (token) h.set('Authorization', 'Bearer ' + token)
  h.set('User-Agent', BROWSER_UA)
  return h
}

let serviceSeeded = false
function seedPro(sqlite: DatabaseSync, id: string, contact: string | null) {
  sqlite.prepare(
    `INSERT INTO pro_profiles (user_id, business_name, categories, bio, service_area_zip,
       visibility, contact, avg_rating, rating_count, verified_status, verified_tier)
     VALUES (?, 'Acme Plumbing', '["Plumbing"]', 'We fix pipes.', '02908', 'live', ?, 4.5, 8, 'approved', 1)`,
  ).run(id, contact)
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end)
     VALUES (?, ?, 'pro_monthly', 'active', ?)`,
  ).run('sub-' + id, id, FUTURE)
  if (!serviceSeeded) {
    sqlite.prepare("INSERT INTO services (id, name, status, sort) VALUES ('svc-1', 'Plumbing', 'approved', 1)").run()
    serviceSeeded = true
  }
}

/** One listed Pro plus every viewer kind, fresh DB per test. */
async function setup(contact: string | null) {
  serviceSeeded = false
  const { sqlite, db } = openDb()
  const tokens: Record<string, string | null> = { guest: null }
  tokens.owner = await actor(sqlite, 'pro-1', 'pro')
  tokens.homeowner = await actor(sqlite, 'hw-1', 'homeowner')
  tokens.realtor = await actor(sqlite, 're-1', 'realtor')
  tokens.otherPro = await actor(sqlite, 'pro-2', 'pro')
  tokens.admin = await actor(sqlite, 'ad-1', 'admin')
  tokens.representative = await actor(sqlite, 'rep-1', 'representative')
  seedPro(sqlite, 'pro-1', contact)
  const env = envOf(db)
  async function get(viewer: string) {
    const res = await prosRouter.request('/pros/pro-1', { headers: headers(tokens[viewer]) }, env as any)
    assert.equal(res.status, 200, viewer + ' load')
    const text = await res.text()
    return { pro: JSON.parse(text).pro, text }
  }
  return { sqlite, db, env, tokens, get }
}

const ALLOWED = ['owner', 'homeowner', 'realtor']
const LOCKED = ['guest', 'otherPro', 'admin', 'representative']
const EMPTY = { phone: '', email: '', website: '' }

function assertLockedClean(text: string, viewer: string) {
  for (const real of [PHONE, EMAIL, SITE]) {
    assert.ok(!text.includes(real), viewer + ' JSON must not carry a real contact value')
  }
  assert.ok(!text.includes('•'), viewer + ' JSON must not carry dot masks')
}

test('all three fields: owner/homeowner/Realtor see them, everyone else gets empty + locked', async () => {
  const { get } = await setup(JSON.stringify({ phone: PHONE, email: EMAIL, website: SITE }))
  for (const viewer of ALLOWED) {
    const { pro } = await get(viewer)
    assert.deepEqual(pro.contact, { phone: PHONE, email: EMAIL, website: SITE }, viewer)
    assert.equal(pro.contact_locked, false, viewer)
    assert.equal(pro.has_contact, true, viewer)
  }
  for (const viewer of LOCKED) {
    const { pro, text } = await get(viewer)
    assert.deepEqual(pro.contact, EMPTY, viewer + ' empty, not dots')
    assert.equal(pro.contact_locked, true, viewer)
    assert.equal(pro.has_contact, true, viewer)
    assertLockedClean(text, viewer)
  }
})

test('one field only: no invented rows, locked still says contact exists', async () => {
  const { get } = await setup(JSON.stringify({ phone: '', email: EMAIL, website: '' }))
  for (const viewer of ALLOWED) {
    const { pro } = await get(viewer)
    assert.deepEqual(pro.contact, { phone: '', email: EMAIL, website: '' }, viewer)
    assert.equal(pro.contact_locked, false, viewer)
  }
  for (const viewer of LOCKED) {
    const { pro, text } = await get(viewer)
    assert.deepEqual(pro.contact, EMPTY, viewer)
    assert.equal(pro.contact_locked, true, viewer)
    assertLockedClean(text, viewer)
  }
})

test('no contact at all: nobody is locked, nobody gets a fake card signal', async () => {
  for (const stored of [null, '', JSON.stringify({ phone: '', email: '', website: '' })]) {
    const { get } = await setup(stored)
    for (const viewer of [...ALLOWED, ...LOCKED]) {
      const { pro, text } = await get(viewer)
      assert.deepEqual(pro.contact, EMPTY, viewer)
      assert.equal(pro.contact_locked, false, viewer + ' never locked without real contact')
      assert.equal(pro.has_contact, false, viewer)
      assert.ok(!text.includes('•'), viewer)
    }
  }
})

test('legacy plain-text contact reads as the one real field it is', async () => {
  const emailCase = await setup(EMAIL)
  assert.deepEqual((await emailCase.get('homeowner')).pro.contact, { phone: '', email: EMAIL, website: '' })
  assert.deepEqual((await emailCase.get('owner')).pro.contact, { phone: '', email: EMAIL, website: '' })
  const guest = await emailCase.get('guest')
  assert.deepEqual(guest.pro.contact, EMPTY)
  assert.equal(guest.pro.contact_locked, true)
  assertLockedClean(guest.text, 'guest')

  const phoneCase = await setup(PHONE)
  assert.deepEqual((await phoneCase.get('realtor')).pro.contact, { phone: PHONE, email: '', website: '' })
  const other = await phoneCase.get('otherPro')
  assert.deepEqual(other.pro.contact, EMPTY)
  assert.equal(other.pro.contact_locked, true)
  assertLockedClean(other.text, 'otherPro')
})

test('hidden phone is not public contact: alone it locks nothing, beside email only email shows', async () => {
  const alone = await setup(JSON.stringify({ phone: PHONE, email: '', website: '', phone_public: false }))
  for (const viewer of [...ALLOWED, ...LOCKED]) {
    const { pro, text } = await alone.get(viewer)
    assert.deepEqual(pro.contact, EMPTY, viewer)
    assert.equal(pro.contact_locked, false, viewer)
    assert.equal(pro.has_contact, false, viewer)
    assert.ok(!text.includes(PHONE), viewer + ' hidden phone never leaves')
  }

  const beside = await setup(JSON.stringify({ phone: PHONE, email: EMAIL, website: '', phone_public: false }))
  for (const viewer of ALLOWED) {
    const { pro, text } = await beside.get(viewer)
    assert.deepEqual(pro.contact, { phone: '', email: EMAIL, website: '' }, viewer)
    assert.ok(!text.includes(PHONE), viewer)
  }
  const guest = await beside.get('guest')
  assert.equal(guest.pro.contact_locked, true, 'the email is real public contact')
  assertLockedClean(guest.text, 'guest')
})

async function patchProfile(env: any, token: string | null, body: Record<string, unknown>) {
  const h = headers(token)
  h.set('Content-Type', 'application/json')
  const res = await prosRouter.request(
    '/me/pro-profile',
    { method: 'PATCH', headers: h, body: JSON.stringify(body) },
    env,
  )
  assert.equal(res.status, 200, 'profile save')
  return res
}

test('website save (no phone switch) keeps an app-hidden phone hidden', async () => {
  const { sqlite, env, tokens, get } = await setup(
    JSON.stringify({ phone: PHONE, email: EMAIL, website: '', phone_public: false }),
  )
  // Exactly the website Settings shape: the three fields, no phone_public.
  await patchProfile(env, tokens.owner, { public_phone: PHONE, public_email: EMAIL, website: SITE })
  const stored = JSON.parse(
    (sqlite.prepare('SELECT contact FROM pro_profiles WHERE user_id = ?').get('pro-1') as any).contact,
  )
  assert.equal(stored.phone_public, false, 'hidden stays hidden')
  const { pro, text } = await get('homeowner')
  assert.deepEqual(pro.contact, { phone: '', email: EMAIL, website: SITE })
  assert.ok(!text.includes(PHONE))
})

test('website save keeps a shown phone shown, and an explicit switch still wins', async () => {
  const shown = await setup(JSON.stringify({ phone: PHONE, email: '', website: '', phone_public: true }))
  await patchProfile(shown.env, shown.tokens.owner, { public_phone: PHONE, public_email: EMAIL, website: '' })
  assert.deepEqual((await shown.get('homeowner')).pro.contact, { phone: PHONE, email: EMAIL, website: '' })

  const hidden = await setup(JSON.stringify({ phone: PHONE, email: '', website: '', phone_public: false }))
  await patchProfile(hidden.env, hidden.tokens.owner, {
    public_phone: PHONE, public_email: '', website: '', phone_public: true,
  })
  assert.deepEqual((await hidden.get('homeowner')).pro.contact, { phone: PHONE, email: '', website: '' },
    'the app switch turning it back on is honoured')

  await patchProfile(hidden.env, hidden.tokens.owner, {
    public_phone: PHONE, public_email: '', website: '', phone_public: false,
  })
  assert.deepEqual((await hidden.get('homeowner')).pro.contact, EMPTY, 'and off again')
})

test('a raw contact-string save that omits the switch also keeps the stored choice', async () => {
  const { sqlite, env, tokens, get } = await setup(
    JSON.stringify({ phone: PHONE, email: '', website: '', phone_public: false }),
  )
  await patchProfile(env, tokens.owner, {
    contact: JSON.stringify({ phone: PHONE, email: EMAIL, website: '' }),
  })
  const stored = JSON.parse(
    (sqlite.prepare('SELECT contact FROM pro_profiles WHERE user_id = ?').get('pro-1') as any).contact,
  )
  assert.equal(stored.phone_public, false)
  assert.deepEqual((await get('owner')).pro.contact, { phone: '', email: EMAIL, website: '' })
})

test('a save that touches no contact field leaves the stored contact alone', async () => {
  const original = JSON.stringify({ phone: PHONE, email: EMAIL, website: '', phone_public: false })
  const { sqlite, env, tokens } = await setup(original)
  await patchProfile(env, tokens.owner, { bio: 'We fix pipes, fast.' })
  const row = sqlite.prepare('SELECT contact FROM pro_profiles WHERE user_id = ?').get('pro-1') as any
  assert.equal(row.contact, original)
})
