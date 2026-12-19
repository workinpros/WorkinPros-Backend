// Business Insights (p235) — counting rules + owner stats math.
// Runs the real routers against a sqlite-backed D1 shim. Proves:
//  - profile views: owner excluded, one per viewer per day, bots and
//    failed loads never count, guests dedupe by fingerprint;
//  - the legacy realtor counter (profile_views / view_count) is retired;
//  - /me/insights is owner-only (401 anon, 403 homeowner);
//  - period math, % change, the "New" case, all-time (no %);
//  - quote success is a sent-cohort rate — unrelated bookings never enter it;
//  - the response rate is the existing getProResponseStats, null on thin data;
//  - phone taps + portal views follow the same honesty rules.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { prosRouter } from './routes/pros'
import { realtorsRouter } from './routes/realtors'
import { insightsRouter } from './routes/insights'
import { recordProfileView, recordPortalView } from './db/insights'

const FUTURE = '2099-01-01T00:00:00.000Z'
const BROWSER_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15'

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

const isoDaysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString()
const dayDaysAgo = (n: number) => isoDaysAgo(n).slice(0, 10)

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
      certifications TEXT, service_area_zip TEXT, visibility TEXT, contact TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE profile_photos (
      id TEXT PRIMARY KEY, pro_id TEXT, key TEXT, caption TEXT, mime TEXT,
      sort INTEGER, created_at TEXT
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
    CREATE TABLE saved_pros (
      homeowner_id TEXT NOT NULL, pro_id TEXT NOT NULL, created_at TEXT
    );
    CREATE TABLE pro_verifications (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, tier INTEGER, status TEXT,
      license_number TEXT, insurance_key TEXT, business_license_key TEXT,
      other_keys TEXT, notes TEXT, reviewer_id TEXT,
      submitted_at TEXT, reviewed_at TEXT
    );
    CREATE TABLE quotes (
      id TEXT PRIMARY KEY, project_id TEXT, pro_id TEXT NOT NULL,
      amount_cents INTEGER, message TEXT, available_dates TEXT,
      status TEXT NOT NULL DEFAULT 'sent', created_at TEXT, updated_at TEXT
    );
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, project_id TEXT,
      quick_job_id TEXT, homeowner_id TEXT, pro_id TEXT, amount_cents INTEGER,
      scheduled_at TEXT, status TEXT NOT NULL DEFAULT 'confirmed',
      completed_at TEXT, cancel_reason TEXT, created_at TEXT, updated_at TEXT,
      pro_marked_done_at TEXT, reminder_day_before_at TEXT, reminder_day_of_at TEXT,
      junk_it_id TEXT
    );
    CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, description TEXT);
    CREATE TABLE project_fanout (
      project_id TEXT NOT NULL, pro_id TEXT NOT NULL, notified_at TEXT NOT NULL
    );
    CREATE TABLE junk_it_fanout (
      request_id TEXT NOT NULL, pro_id TEXT NOT NULL, notified_at TEXT NOT NULL
    );
    CREATE TABLE profile_save_events (id TEXT PRIMARY KEY, homeowner_id TEXT, profile_user_id TEXT, created_at TEXT);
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
    CREATE TABLE realtor_leads (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, name TEXT, contact TEXT,
      intent TEXT, message TEXT, user_id TEXT, created_at TEXT
    );
  `)
  // The real migration creates the insights tables — run it verbatim.
  const migration = readFileSync('worker/db/migrations/0097_insights.sql', 'utf8')
  sqlite.exec(migration)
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

function envOf(db: ReturnType<typeof d1>) {
  return { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
}

function headers(token: string | null, ip = '10.0.0.9', ua = BROWSER_UA) {
  const h = new Headers()
  if (token) h.set('Authorization', 'Bearer ' + token)
  h.set('CF-Connecting-IP', ip)
  h.set('User-Agent', ua)
  return h
}

function seedPro(sqlite: DatabaseSync, id = 'pro-full') {
  sqlite.prepare(
    `INSERT INTO pro_profiles (user_id, business_name, categories, bio, service_area_zip,
       visibility, contact, avg_rating, rating_count, verified_status, verified_tier)
     VALUES (?, 'Acme Plumbing', '["Plumbing"]', 'We fix pipes.', '02908', 'live',
       '{"phone":"401-555-0100"}', 4.5, 8, 'approved', 1)`,
  ).run(id)
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end)
     VALUES (?, ?, 'pro_monthly', 'active', '${FUTURE}')`,
  ).run('sub-' + id, id)
  sqlite.prepare("INSERT INTO services (id, name, status, sort) VALUES ('svc-1', 'Plumbing', 'approved', 1)").run()
}

function seedRealtor(sqlite: DatabaseSync, id = 'realtor-full') {
  sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility)
     VALUES (?, 'RI Realtor', 'Acme Realty', '["Providence, RI"]', 'full.jpg', 'live')`,
  ).run(id)
  sqlite.prepare(
    `INSERT INTO subscriptions (id, user_id, plan, status, current_period_end)
     VALUES (?, ?, 'realtor_yearly', 'active', '${FUTURE}')`,
  ).run('sub-' + id, id)
}

function viewDays(sqlite: DatabaseSync, profileId: string): { day: string; views: number }[] {
  const rows = sqlite.prepare(
    'SELECT day, views FROM profile_view_days WHERE profile_user_id = ? ORDER BY day',
  ).all(profileId) as { day: string; views: number }[]
  return rows.map((r) => ({ day: r.day, views: r.views }))
}

// ---------------------------------------------------------------------------
// Counting rules (function level)
// ---------------------------------------------------------------------------

test('recordProfileView: guest counts once per day per fingerprint', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare("INSERT INTO users (id, role, email) VALUES ('pro-x', 'pro', 'x@example.com')").run()
  const ctx = { viewerId: null, ip: '1.2.3.4', userAgent: BROWSER_UA }
  assert.equal(await recordProfileView(db as any, 'pro-x', ctx), true)
  assert.equal(await recordProfileView(db as any, 'pro-x', ctx), false, 'refresh does not double-count')
  assert.equal(await recordProfileView(db as any, 'pro-x', { ...ctx, ip: '5.6.7.8' }), true, 'a different visitor counts')
  assert.deepEqual(viewDays(sqlite, 'pro-x'), [{ day: dayDaysAgo(0), views: 2 }])
})

test('recordProfileView: owner, bots, and missing UA never count', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare("INSERT INTO users (id, role, email) VALUES ('pro-x', 'pro', 'x@example.com')").run()
  assert.equal(await recordProfileView(db as any, 'pro-x', { viewerId: 'pro-x', ip: '1.1.1.1', userAgent: BROWSER_UA }), false, 'owner')
  assert.equal(await recordProfileView(db as any, 'pro-x', { viewerId: null, ip: '1.1.1.1', userAgent: 'Googlebot/2.1' }), false, 'bot')
  assert.equal(await recordProfileView(db as any, 'pro-x', { viewerId: null, ip: '1.1.1.1', userAgent: null }), false, 'no UA')
  assert.equal(await recordProfileView(db as any, 'pro-x', { viewerId: 'someone-else', ip: '1.1.1.1', userAgent: BROWSER_UA }), true, 'signed-in non-owner counts')
  assert.equal(await recordProfileView(db as any, 'pro-x', { viewerId: 'someone-else', ip: '9.9.9.9', userAgent: BROWSER_UA }), false, 'same account, new IP — still one per day')
  assert.deepEqual(viewDays(sqlite, 'pro-x'), [{ day: dayDaysAgo(0), views: 1 }])
})

test('recordPortalView: per-link dedupe, realtor previews excluded', async () => {
  const { sqlite, db } = openDb()
  sqlite.prepare("INSERT INTO users (id, role, email) VALUES ('realtor-1', 'realtor', 'r1@example.com')").run()
  const guest = { viewerId: null, ip: '2.2.2.2', userAgent: BROWSER_UA }
  assert.equal(await recordPortalView(db as any, 'hash-a', 'realtor-1', guest), true)
  assert.equal(await recordPortalView(db as any, 'hash-a', 'realtor-1', guest), false, 'same link + viewer + day')
  assert.equal(await recordPortalView(db as any, 'hash-b', 'realtor-1', guest), true, 'a different client link counts')
  assert.equal(await recordPortalView(db as any, 'hash-a', 'realtor-1', { viewerId: 'realtor-1', ip: '2.2.2.2', userAgent: BROWSER_UA }), false, 'realtor own preview')
  const row = sqlite.prepare('SELECT views FROM portal_view_days WHERE realtor_id = ?').get('realtor-1') as any
  assert.equal(row.views, 2)
})

// ---------------------------------------------------------------------------
// Route-level view counting
// ---------------------------------------------------------------------------

test('GET /realtors/:id counts a successful load once; owner and 404s never count', async () => {
  const { sqlite, db } = openDb()
  const env = envOf(db)
  const ownerTok = await actor(sqlite, 'realtor-full', 'realtor')
  await actor(sqlite, 'realtor-bare', 'realtor')
  await actor(sqlite, 'owner-1', 'homeowner')
  seedRealtor(sqlite)
  sqlite.prepare(
    "INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, visibility) VALUES ('realtor-bare', 'New', '', '[]', 'live')",
  ).run()

  const r1 = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(null) }, env as any)
  assert.equal(r1.status, 200)
  const r2 = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(null) }, env as any)
  assert.equal(r2.status, 200)
  assert.deepEqual(viewDays(sqlite, 'realtor-full'), [{ day: dayDaysAgo(0), views: 1 }], 'repeat load deduped')

  const r3 = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(ownerTok) }, env as any)
  assert.equal(r3.status, 200)
  assert.deepEqual(viewDays(sqlite, 'realtor-full'), [{ day: dayDaysAgo(0), views: 1 }], 'owner view not counted')

  const r4 = await realtorsRouter.request('/realtors/realtor-bare', { headers: headers(null, '10.9.9.9') }, env as any)
  assert.equal(r4.status, 404)
  assert.deepEqual(viewDays(sqlite, 'realtor-bare'), [], 'failed load not counted')

  const legacy = sqlite.prepare('SELECT COUNT(*) AS n FROM profile_views').get() as any
  assert.equal(legacy.n, 0, 'legacy profile_views table no longer written')
  const prof = sqlite.prepare('SELECT view_count FROM realtor_profiles WHERE user_id = ?').get('realtor-full') as any
  assert.equal(prof.view_count, 0, 'legacy view_count counter retired')
})

test('p242: GET /realtors/:id recognises Bearer app users (views + owner view)', async () => {
  const { sqlite, db } = openDb()
  const env = envOf(db)
  const ownerTok = await actor(sqlite, 'realtor-full', 'realtor')
  const aTok = await actor(sqlite, 'owner-1', 'homeowner')
  const bTok = await actor(sqlite, 'owner-2', 'homeowner')
  seedRealtor(sqlite)
  sqlite.prepare("UPDATE realtor_profiles SET contact = 'sam@example.com', public_email = 'hello@acme-example.com' WHERE user_id = 'realtor-full'").run()
  sqlite.prepare(
    "INSERT INTO realtor_listings (id, realtor_id, title, status) VALUES ('lst-hidden', 'realtor-full', 'Hidden house', 'hidden')",
  ).run()

  // Same IP + UA for everyone: cookie-only code deduped all of these to 1.
  const rA = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(aTok) }, env as any)
  assert.equal(rA.status, 200)
  const bodyA = await rA.json() as any
  const rB = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(bTok) }, env as any)
  assert.equal(rB.status, 200)
  assert.deepEqual(viewDays(sqlite, 'realtor-full'), [{ day: dayDaysAgo(0), views: 2 }], 'two app accounts = 2 views')

  // Dec 17 contact: a signed-in homeowner gets the opted-in public
  // email, never the legacy login-email string; no hidden listing,
  // profile_verified and never a bare verified key.
  assert.equal(bodyA.realtor.contact, '')
  assert.equal(bodyA.realtor.email, 'hello@acme-example.com')
  assert.equal(bodyA.realtor.contact_locked, false)
  assert.equal(bodyA.realtor.has_contact, true)
  assert.deepEqual(bodyA.listings, [])
  assert.equal(bodyA.realtor.profile_verified, true)
  assert.equal('verified' in bodyA.realtor, false)

  const rOwner = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(ownerTok) }, env as any)
  assert.equal(rOwner.status, 200)
  const bodyOwner = await rOwner.json() as any
  assert.deepEqual(viewDays(sqlite, 'realtor-full'), [{ day: dayDaysAgo(0), views: 2 }], 'owner app view adds 0')
  assert.equal(bodyOwner.realtor.contact, '', 'legacy string is never published')
  assert.equal(bodyOwner.realtor.email, 'hello@acme-example.com', 'owner sees own public contact')
  assert.equal(bodyOwner.realtor.contact_locked, false)
  assert.deepEqual(bodyOwner.listings.map((l: any) => l.id), ['lst-hidden'], 'owner sees own hidden listing')
  assert.equal('verified' in bodyOwner.realtor, false)

  // Expired membership: hidden from everyone but the owner (existing rule,
  // now true for the app owner too).
  sqlite.prepare("UPDATE subscriptions SET status = 'cancelled' WHERE user_id = 'realtor-full'").run()
  const rPublic = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(aTok) }, env as any)
  assert.equal(rPublic.status, 404)
  const rOwner2 = await realtorsRouter.request('/realtors/realtor-full', { headers: headers(ownerTok) }, env as any)
  assert.equal(rOwner2.status, 200)
  assert.deepEqual(viewDays(sqlite, 'realtor-full'), [{ day: dayDaysAgo(0), views: 2 }], 'still no owner view counted')
})

test('GET /pros/:id counts a successful load once; 404s never count', async () => {
  const { sqlite, db } = openDb()
  const env = envOf(db)
  await actor(sqlite, 'pro-full', 'pro')
  seedPro(sqlite)

  const r1 = await prosRouter.request('/pros/pro-full', { headers: headers(null) }, env as any)
  assert.equal(r1.status, 200)
  await prosRouter.request('/pros/pro-full', { headers: headers(null) }, env as any)
  assert.deepEqual(viewDays(sqlite, 'pro-full'), [{ day: dayDaysAgo(0), views: 1 }])

  const r404 = await prosRouter.request('/pros/no-such-pro', { headers: headers(null, '10.8.8.8') }, env as any)
  assert.equal(r404.status, 404)
  assert.deepEqual(viewDays(sqlite, 'no-such-pro'), [])
})

// ---------------------------------------------------------------------------
// /me/insights — auth, period math, % change, quote success, response rate
// ---------------------------------------------------------------------------

async function insightsWorld() {
  const { sqlite, db } = openDb()
  const env = envOf(db)
  const proTok = await actor(sqlite, 'pro-full', 'pro')
  const hwTok = await actor(sqlite, 'owner-1', 'homeowner')
  seedPro(sqlite)
  return { sqlite, db, env, proTok, hwTok }
}

function seedProActivity(sqlite: DatabaseSync) {
  const ins = (sql: string, ...args: any[]) => sqlite.prepare(sql).run(...args)
  // Quotes: 3 sent in the current 7d window (1 accepted), 1 sent 10 days ago (accepted).
  ins("INSERT INTO quotes (id, project_id, pro_id, amount_cents, status, created_at, updated_at) VALUES ('q1', 'p1', 'pro-full', 10000, 'accepted', ?, ?)", isoDaysAgo(2), isoDaysAgo(1))
  ins("INSERT INTO quotes (id, project_id, pro_id, amount_cents, status, created_at, updated_at) VALUES ('q2', 'p2', 'pro-full', 10000, 'sent', ?, ?)", isoDaysAgo(2), isoDaysAgo(2))
  ins("INSERT INTO quotes (id, project_id, pro_id, amount_cents, status, created_at, updated_at) VALUES ('q3', 'p3', 'pro-full', 10000, 'declined', ?, ?)", isoDaysAgo(3), isoDaysAgo(3))
  ins("INSERT INTO quotes (id, project_id, pro_id, amount_cents, status, created_at, updated_at) VALUES ('q0', 'p0', 'pro-full', 10000, 'accepted', ?, ?)", isoDaysAgo(10), isoDaysAgo(9))
  // Bookings: 1 won in window; 1 cancelled in window (not won); 1 completed
  // (created long ago, completed 3 days ago); 1 quick-job booking in window —
  // a booking, but it must NOT move the quote-success rate.
  ins("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status, created_at, updated_at) VALUES ('b1', 'quote', 'q1', 'owner-1', 'pro-full', 'confirmed', ?, ?)", isoDaysAgo(1), isoDaysAgo(1))
  ins("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status, created_at, updated_at) VALUES ('b2', 'quote', 'q2', 'owner-1', 'pro-full', 'cancelled', ?, ?)", isoDaysAgo(1), isoDaysAgo(1))
  ins("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status, completed_at, created_at, updated_at) VALUES ('b3', 'quote', 'q0', 'owner-1', 'pro-full', 'completed', ?, ?, ?)", isoDaysAgo(3), isoDaysAgo(20), isoDaysAgo(3))
  ins("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status, created_at, updated_at) VALUES ('b4', 'quick_job', 'qb1', 'owner-1', 'pro-full', 'confirmed', ?, ?)", isoDaysAgo(1), isoDaysAgo(1))
  // Leads: 2 project fanout + 1 junk fanout, all in window.
  ins("INSERT INTO project_fanout (project_id, pro_id, notified_at) VALUES ('p1', 'pro-full', ?)", isoDaysAgo(1))
  ins("INSERT INTO project_fanout (project_id, pro_id, notified_at) VALUES ('p2', 'pro-full', ?)", isoDaysAgo(2))
  ins("INSERT INTO junk_it_fanout (request_id, pro_id, notified_at) VALUES ('j1', 'pro-full', ?)", isoDaysAgo(1))
  // Saves + a new conversation in window.
  ins("INSERT INTO saved_pros (homeowner_id, pro_id, created_at) VALUES ('owner-1', 'pro-full', ?)", isoDaysAgo(1))
  ins("INSERT INTO profile_save_events (id, homeowner_id, profile_user_id, created_at) VALUES ('se1','owner-1','pro-full',?)", isoDaysAgo(1))
  ins("INSERT INTO conversations (id, participant_a, participant_b, created_at) VALUES ('c0', 'owner-1', 'pro-full', ?)", isoDaysAgo(1))
  ins("INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES ('c0m','c0','owner-1','hi',?)", isoDaysAgo(1))
  ins("INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES ('c0r','c0','pro-full','hello',?)", isoDaysAgo(0))
  // One published review in window.
  ins("INSERT INTO reviews (id, target_id, author_id, direction, rating, is_published, published_at, created_at) VALUES ('r1', 'pro-full', 'owner-1', 'hw_to_pro', 5, 1, ?, ?)", isoDaysAgo(2), isoDaysAgo(2))
  // Views: 5 today + 2 three days ago (current window 7), 7 ten days ago (previous window 7).
  ins('INSERT INTO profile_view_days (profile_user_id, day, views) VALUES (\'pro-full\', ?, 5)', dayDaysAgo(0))
  ins('INSERT INTO profile_view_days (profile_user_id, day, views) VALUES (\'pro-full\', ?, 2)', dayDaysAgo(3))
  ins('INSERT INTO profile_view_days (profile_user_id, day, views) VALUES (\'pro-full\', ?, 7)', dayDaysAgo(10))
  // Response rate: 3 threads, each with an inbound message and a pro reply.
  for (let i = 1; i <= 3; i++) {
    ins("INSERT INTO conversations (id, participant_a, participant_b, created_at) VALUES (?, 'owner-1', 'pro-full', ?)", 'rc' + i, isoDaysAgo(30))
    ins("INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES (?, ?, 'owner-1', 'hi', ?)", 'rm-in-' + i, 'rc' + i, isoDaysAgo(30))
    ins("INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES (?, ?, 'pro-full', 'hello', ?)", 'rm-out-' + i, 'rc' + i, isoDaysAgo(29))
  }
}

test('GET /me/insights: owner-only (401 anon, 403 homeowner)', async () => {
  const { env } = await insightsWorld()
  const anon = await insightsRouter.request('/me/insights?period=7', { headers: headers(null) }, env as any)
  assert.equal(anon.status, 401)
  const { hwTok } = await insightsWorld()
  const hw = await insightsRouter.request('/me/insights?period=7', { headers: headers(hwTok) }, env as any)
  assert.equal(hw.status, 403)
})

test('GET /me/insights (pro, 7d): cards, period math, % change, New, quote success, response rate', async () => {
  const { sqlite, env, proTok } = await insightsWorld()
  seedProActivity(sqlite)
  const res = await insightsRouter.request('/me/insights?period=7', { headers: headers(proTok) }, env as any)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.role, 'pro')
  assert.equal(body.views_tracking_since, dayDaysAgo(10))

  const card = (k: string) => body.cards.find((s: any) => s.key === k)
  const row = (k: string) => body.rows.find((s: any) => s.key === k)
  assert.deepEqual(body.cards.map((s: any) => s.key), ['views', 'leads', 'quotes_sent', 'jobs_won'])

  assert.equal(card('views').value, 7)
  assert.equal(card('views').prev_value, 7)
  assert.equal(card('views').change_pct, 0)
  assert.equal(card('leads').value, 3)
  assert.equal(card('leads').is_new, true, 'previous period was zero → New, not a fake %')
  assert.equal(card('leads').change_pct, null)
  assert.equal(card('quotes_sent').value, 3)
  assert.equal(card('quotes_sent').prev_value, 1)
  assert.equal(card('quotes_sent').change_pct, 200)
  // p449 (audit 127): a job that was later cancelled no longer counts
  // as 'Jobs won' -- 2 of the 3 window bookings survive as won.
  assert.equal(card('jobs_won').value, 2, 'cancelled jobs do not count as won; older excluded')

  assert.equal(row('jobs_completed').value, 1)
  assert.equal(row('saves').value, 1)
  assert.equal(row('messages').value, 1)
  assert.equal(row('reviews_new').value, 1)
  assert.equal(row('rating_avg').value, 4.5)
  assert.equal(row('rating_avg').sample, 8)

  const qs = row('quote_success')
  assert.equal(qs.value, 33, '1 of 3 quotes sent in the window was accepted')
  assert.equal(qs.prev_value, 100)
  assert.equal(qs.change_pp, -67)

  const rr = row('response_rate')
  assert.equal(rr.value, 100)
  assert.equal(rr.sample, 4)

  assert.equal(body.series.granularity, 'day')
  assert.equal(body.series.points.length, 7)
  assert.equal(body.series.points.reduce((a: number, p: any) => a + p.value, 0), 7)
})

test('GET /me/insights (pro, all): totals with no comparison invented', async () => {
  const { sqlite, env, proTok } = await insightsWorld()
  seedProActivity(sqlite)
  const res = await insightsRouter.request('/me/insights?period=all', { headers: headers(proTok) }, env as any)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  const card = (k: string) => body.cards.find((s: any) => s.key === k)
  assert.equal(card('quotes_sent').value, 4)
  assert.equal(card('views').value, 14)
  for (const s of [...body.cards, ...body.rows]) {
    assert.equal(s.change_pct, null, s.key + ' must not invent a % for all time')
    assert.equal(s.is_new, false, s.key)
  }
  assert.equal(body.series.granularity, 'week')
})

test('GET /me/insights: response rate is null (not invented) below the 3-thread sample', async () => {
  const { env, proTok } = await insightsWorld()
  const res = await insightsRouter.request('/me/insights?period=30', { headers: headers(proTok) }, env as any)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  const rr = body.rows.find((s: any) => s.key === 'response_rate')
  assert.equal(rr.value, null)
  assert.match(rr.note ?? '', /Not enough messages yet/)
  const qs = body.rows.find((s: any) => s.key === 'quote_success')
  assert.equal(qs.value, null, 'no quotes sent → no rate')
})

test('GET /me/insights (realtor, 30d): requests, showings, inquiries, portal views', async () => {
  const { sqlite, db } = openDb()
  const env = envOf(db)
  const realtorTok = await actor(sqlite, 'realtor-full', 'realtor')
  await actor(sqlite, 'owner-1', 'homeowner')
  seedRealtor(sqlite)
  const ins = (sql: string, ...args: any[]) => sqlite.prepare(sql).run(...args)
  ins("INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, status, listing_id, created_at, updated_at) VALUES ('cr1', 'realtor-full', 'owner-1', ?, 'pending', NULL, ?, ?)", isoDaysAgo(1), isoDaysAgo(1), isoDaysAgo(1))
  ins("INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, status, listing_id, created_at, updated_at) VALUES ('cr2', 'realtor-full', 'owner-1', ?, 'accepted', NULL, ?, ?)", isoDaysAgo(2), isoDaysAgo(2), isoDaysAgo(2))
  ins("INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, status, listing_id, created_at, updated_at) VALUES ('cr3', 'realtor-full', 'owner-1', ?, 'pending', 'listing-1', ?, ?)", isoDaysAgo(1), isoDaysAgo(1), isoDaysAgo(1))
  ins("INSERT INTO realtor_leads (id, realtor_id, name, contact, intent, created_at) VALUES ('rl1', 'realtor-full', 'Pat', 'pat@example.com', 'buying', ?)", isoDaysAgo(2))
  ins("INSERT INTO saved_realtors (homeowner_id, realtor_id, created_at) VALUES ('owner-1', 'realtor-full', ?)", isoDaysAgo(1))
  ins("INSERT INTO profile_save_events (id, homeowner_id, profile_user_id, created_at) VALUES ('se2','owner-1','realtor-full',?)", isoDaysAgo(1))
  ins('INSERT INTO portal_view_days (realtor_id, day, views) VALUES (\'realtor-full\', ?, 3)', dayDaysAgo(0))
  ins('INSERT INTO profile_view_days (profile_user_id, day, views) VALUES (\'realtor-full\', ?, 4)', dayDaysAgo(1))

  const res = await insightsRouter.request('/me/insights?period=30', { headers: headers(realtorTok) }, env as any)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.role, 'realtor')
  assert.deepEqual(body.cards.map((s: any) => s.key), ['views', 'requests', 'showings', 'saves'])
  const card = (k: string) => body.cards.find((s: any) => s.key === k)
  const row = (k: string) => body.rows.find((s: any) => s.key === k)
  assert.equal(card('views').value, 4)
  assert.equal(card('requests').value, 2)
  assert.equal(card('showings').value, 1)
  assert.equal(card('saves').value, 1)
  assert.equal(row('inquiries').value, 1)
  assert.equal(row('portal_views').value, 3)
  assert.equal(body.views_tracking_since, dayDaysAgo(1))
})

// ---------------------------------------------------------------------------
// Phone taps
// ---------------------------------------------------------------------------

test('POST /insights/phone-tap: counts once per viewer per day; owner and bots excluded', async () => {
  const { sqlite, db } = openDb()
  const env = envOf(db)
  const proTok = await actor(sqlite, 'pro-full', 'pro')
  await actor(sqlite, 'owner-1', 'homeowner')
  seedPro(sqlite)
  const post = (token: string | null, ip = '10.0.0.9', ua = BROWSER_UA, target = 'pro-full') =>
    insightsRouter.request('/insights/phone-tap', {
      method: 'POST',
      headers: { ...Object.fromEntries(headers(token, ip, ua)), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: target }),
    }, env as any)

  const r1 = await post(null)
  assert.equal(r1.status, 200)
  assert.equal((await r1.json() as any).counted, true)
  const r2 = await post(null)
  assert.equal((await r2.json() as any).counted, false, 'same viewer, same day — no double count')
  const r3 = await post(proTok, '10.7.7.7')
  assert.equal((await r3.json() as any).counted, false, 'the owner tapping their own call button does not count')
  const r4 = await post(null, '10.6.6.6', 'Googlebot/2.1')
  assert.equal((await r4.json() as any).counted, false, 'bots do not count')
  const r5 = await post(null, '10.5.5.5', BROWSER_UA, 'owner-1')
  assert.equal(r5.status, 404, 'a homeowner is not a tappable business profile')

  const row = sqlite.prepare('SELECT taps FROM phone_tap_days WHERE profile_user_id = ?').get('pro-full') as any
  assert.equal(row.taps, 1)
})
