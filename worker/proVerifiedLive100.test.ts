// #100: a Pro's "Profile verified" badge is computed LIVE, like the
// Realtor side. The stored grant (pro_profiles.verified_status =
// 'approved', from autoApproveProBadge) only shows while the basics
// that earned it — full name + business name + phone — are still
// present. Remove one and every payload drops the badge; put it back
// and the badge returns. The stored row is never rewritten.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { getConversationPeerCard } from './db/queries'
import { prosRouter } from './routes/pros'
import {
  liveProVerifiedStatus, proBadgeBasicsComplete, proBadgeMissing,
} from './services/proVisibility'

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
      deleted_at TEXT, updated_at TEXT, created_at TEXT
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
      years_in_business INTEGER, visibility TEXT, created_at TEXT,
      license_no TEXT, certifications TEXT, contact TEXT
    );
    CREATE TABLE services (
      id TEXT, name TEXT, category_group TEXT, icon TEXT,
      requires_verification INTEGER, status TEXT, created_by TEXT,
      sort INTEGER, created_at TEXT
    );
    INSERT INTO services (id, name, status, sort) VALUES ('s2', 'Plumbing', 'approved', 2);
    CREATE TABLE lead_preferences (
      pro_id TEXT PRIMARY KEY, categories TEXT, max_distance_mi REAL,
      min_budget_cents INTEGER, min_rating REAL, updated_at TEXT
    );
    CREATE TABLE profile_views (
      id TEXT PRIMARY KEY, profile_user_id TEXT NOT NULL,
      viewer_ip_hash TEXT, created_at TEXT
    );
    CREATE TABLE profile_photos (
      id TEXT PRIMARY KEY, pro_id TEXT, key TEXT, sort INTEGER, created_at TEXT
    );
    CREATE TABLE media (key TEXT PRIMARY KEY, mime TEXT);
    CREATE TABLE reviews (
      id TEXT PRIMARY KEY, target_id TEXT, author_id TEXT, direction TEXT,
      is_published INTEGER, rating_quality REAL, rating_communication REAL,
      rating_timeliness REAL, rating_value REAL, created_at TEXT,
      booking_id TEXT, published_at TEXT
    );
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY, pro_id TEXT, homeowner_id TEXT, status TEXT,
      created_at TEXT, project_id TEXT, quick_job_id TEXT
    );
    CREATE TABLE quick_jobs (
      id TEXT PRIMARY KEY, description TEXT, owner_id TEXT,
      category TEXT, address TEXT
    );
    CREATE TABLE quotes (id TEXT PRIMARY KEY, project_id TEXT, pro_id TEXT, status TEXT);
    CREATE TABLE quick_job_bids (id TEXT PRIMARY KEY, quick_job_id TEXT, pro_id TEXT, status TEXT);
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, participant_a TEXT, participant_b TEXT,
      project_id TEXT, booking_id TEXT, created_at TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, conversation_id TEXT, sender_id TEXT, created_at TEXT
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, category TEXT,
      status TEXT, budget_min_cents INTEGER, budget_max_cents INTEGER,
      address TEXT, description TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, brokerage TEXT, areas_served TEXT,
      photo_key TEXT, verified_status TEXT, visibility TEXT
    , visibility_chosen_at TEXT);
  `)
  return { sqlite, db: d1(sqlite) as any }
}

function envOf(db: any) {
  return {
    DB: db, WORKER_ENV: 'local', STRIPE_SECRET_KEY: 'sk_test_dummy',
    PUBLIC_ORIGIN: 'https://www.workinpros.com', SESSION_HMAC_KEY: 'test-secret',
  }
}

async function seedPro(sqlite: DatabaseSync) {
  sqlite.prepare(
    "INSERT INTO users (id, role, email, full_name, phone, status) VALUES ('pro-1', 'pro', 'pro1@example.com', 'Pat Doe', '401-555-0100', 'active')",
  ).run()
  sqlite.prepare(
    `INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, bio,
       avg_rating, rating_count, visibility, verified_status, verified_tier)
     VALUES ('pro-1', 'Pat Plumbing', '["Plumbing"]', '02908', 'Bio', 4.5, 3, 'live', 'approved', 1)`,
  ).run()
  sqlite.prepare(
    "INSERT INTO subscriptions (id, user_id, plan, status, current_period_end) VALUES ('sub-1', 'pro-1', 'pro_monthly', 'active', ?)",
  ).run(FUTURE)
  sqlite.prepare(
    "INSERT INTO users (id, role, email, full_name, status) VALUES ('home-1', 'homeowner', 'home1@example.com', 'Home Owner', 'active')",
  ).run()
}

async function getProfile(db: any) {
  const res = await prosRouter.request('/pros/pro-1', {}, envOf(db) as any)
  assert.equal(res.status, 200)
  return ((await res.json()) as any).pro
}

test('helpers: the badge bar is name + business name + phone', () => {
  assert.deepEqual(proBadgeMissing({ full_name: 'Pat', business_name: 'Pat Co', phone: '401' }), [])
  assert.deepEqual(proBadgeMissing({ full_name: ' ', business_name: 'Pat Co', phone: '401' }), ['name'])
  assert.deepEqual(proBadgeMissing({ full_name: 'Pat', business_name: '', phone: '401' }), ['business name'])
  assert.deepEqual(proBadgeMissing({ full_name: 'Pat', business_name: 'Pat Co', phone: null }), ['phone'])
  assert.equal(proBadgeBasicsComplete({ full_name: 'Pat', business_name: 'Pat Co', phone: '401' }), true)
  const base = { verified_status: 'approved', verified_tier: 1, full_name: 'Pat', business_name: 'Pat Co', phone: '401' }
  assert.deepEqual(liveProVerifiedStatus(base), { verified_status: 'approved', verified_tier: 1 })
  assert.deepEqual(liveProVerifiedStatus({ ...base, phone: '' }), { verified_status: 'none', verified_tier: 0 })
  assert.deepEqual(liveProVerifiedStatus({ ...base, verified_status: 'pending', phone: '' }),
    { verified_status: 'pending', verified_tier: 1 })
})

test('public profile: badge follows the basics live, stored grant untouched', async () => {
  const { sqlite, db } = openDb()
  await seedPro(sqlite)
  let pro = await getProfile(db)
  assert.equal(pro.verified_status, 'approved')
  assert.equal(pro.verified_tier, 1)

  sqlite.prepare("UPDATE users SET phone = NULL WHERE id = 'pro-1'").run()
  pro = await getProfile(db)
  assert.equal(pro.verified_status, 'none', 'phone removed -> badge gone')
  assert.equal(pro.verified_tier, 0)
  const stored = sqlite.prepare("SELECT verified_status FROM pro_profiles WHERE user_id = 'pro-1'").get() as any
  assert.equal(stored.verified_status, 'approved', 'stored grant is history, not rewritten')

  sqlite.prepare("UPDATE users SET phone = '401-555-0100' WHERE id = 'pro-1'").run()
  sqlite.prepare("UPDATE pro_profiles SET business_name = '' WHERE user_id = 'pro-1'").run()
  pro = await getProfile(db)
  assert.equal(pro.verified_status, 'none', 'business name removed -> badge gone')

  sqlite.prepare("UPDATE pro_profiles SET business_name = 'Pat Plumbing' WHERE user_id = 'pro-1'").run()
  pro = await getProfile(db)
  assert.equal(pro.verified_status, 'approved', 'basics restored -> badge back')
})

test('peer card: is_verified follows the same live rule', async () => {
  const { sqlite, db } = openDb()
  await seedPro(sqlite)
  const conv = { id: 'conv-1', participant_a: 'home-1', participant_b: 'pro-1' }
  let card = await getConversationPeerCard(db, conv, 'home-1')
  assert.equal(card?.user.is_verified, true)
  sqlite.prepare("UPDATE users SET phone = '' WHERE id = 'pro-1'").run()
  card = await getConversationPeerCard(db, conv, 'home-1')
  assert.equal(card?.user.is_verified, false, 'phone removed -> peer card drops the mark')
})
