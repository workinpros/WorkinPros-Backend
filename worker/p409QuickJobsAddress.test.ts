// p409: Quick Jobs exact address is owner/awarded-only.
// The retired open feed (p370) nulled lat/lng but spread the whole row,
// so a subscribed non-owner pro still got the exact `address` string.
// Now the feed nulls address too, and the (unreachable since writes
// retired, bulk fan-out skips enrichment) new_quick_job email body no
// longer carries it either. Access rule left: the owner keeps the
// address on /quick-jobs/mine and the owner-only bids read; the awarded
// pro keeps it only through their own historical booking (bookings list
// is scoped to the parties, conversation card booking is pair-scoped);
// admin-permission moderation list/search are unchanged. A pro's own
// bids read never joined the job row. No row is deleted, writes stay 410.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { quickJobsRouter } from './routes/quickjobs'
import { bookingsRouter } from './routes/bookings'

const STREET = '742 Private Street, Cranston, RI 02910'
const AWARDED_STREET = '9 Awarded Lane, Providence, RI 02903'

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
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT, status TEXT, current_period_end TEXT,
      source TEXT, external_id TEXT, stripe_subscription_id TEXT
    );
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT,
      service_area_zip TEXT, service_radius_mi INTEGER, bio TEXT,
      logo_key TEXT, banner_key TEXT, visibility TEXT, created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE quick_jobs (
      id TEXT PRIMARY KEY, owner_id TEXT, category TEXT, description TEXT,
      photo_keys TEXT, preferred_date TEXT, address TEXT, lat REAL, lng REAL,
      status TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE quick_job_bids (
      id TEXT PRIMARY KEY, quick_job_id TEXT, pro_id TEXT,
      amount_cents INTEGER, note TEXT, availability TEXT, status TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, title TEXT, category TEXT, address TEXT, description TEXT
    );
    CREATE TABLE junk_it_requests (
      id TEXT PRIMARY KEY, description TEXT, address TEXT
    );
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, project_id TEXT,
      quick_job_id TEXT, junk_it_id TEXT, homeowner_id TEXT, pro_id TEXT,
      amount_cents INTEGER, scheduled_at TEXT, status TEXT, cancel_reason TEXT,
      completed_at TEXT, pro_marked_done_at TEXT, created_at TEXT, updated_at TEXT
    );
  `)
  return { sqlite, db: d1(sqlite) }
}

function envOf(db: ReturnType<typeof d1>) {
  return { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
}
const ctx = { waitUntil() {}, passThroughOnException() {} }

async function actor(sqlite: DatabaseSync, id: string, role: string) {
  sqlite.prepare(
    "INSERT INTO users (id, role, email, full_name, status) VALUES (?, ?, ?, ?, 'active')",
  ).run(id, role, id + '@example.com', 'Name ' + id)
  const raw = 'p409-' + id
  const now = Date.now()
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(
    'sess-' + id, id, await hashToken(raw),
    new Date(now + 6 * 86_400_000).toISOString(),
    new Date(now).toISOString(),
  )
  return { Authorization: 'Bearer ' + raw }
}

async function seed(sqlite: DatabaseSync) {
  const owner = await actor(sqlite, 'owner-1', 'homeowner')
  const pro = await actor(sqlite, 'pro-1', 'pro') // bidder, never awarded
  const awarded = await actor(sqlite, 'pro-2', 'pro')
  for (const id of ['pro-1', 'pro-2']) {
    sqlite.prepare('UPDATE users SET lat = 41.83, lng = -71.4 WHERE id = ?').run(id)
    sqlite.prepare(
      `INSERT INTO pro_profiles (user_id, business_name, categories, service_radius_mi, visibility)
       VALUES (?, 'Pro Co', '["Plumbing"]', 25, 'live')`,
    ).run(id)
  }
  sqlite.prepare(
    `INSERT INTO quick_jobs (id, owner_id, category, description, photo_keys,
       preferred_date, address, lat, lng, status, created_at)
     VALUES ('job-1', 'owner-1', 'Plumbing', 'Fix it', '[]', '2026-12-20',
       ?, 41.83, -71.4, 'open', '2026-12-01')`,
  ).run(STREET)
  sqlite.prepare(
    `INSERT INTO quick_jobs (id, owner_id, category, description, photo_keys,
       preferred_date, address, lat, lng, status, created_at)
     VALUES ('job-2', 'owner-1', 'Plumbing', 'Done job', '[]', '2026-11-20',
       ?, 41.83, -71.4, 'awarded', '2026-11-01')`,
  ).run(AWARDED_STREET)
  sqlite.prepare(
    `INSERT INTO quick_job_bids (id, quick_job_id, pro_id, amount_cents, status, created_at)
     VALUES ('bid-1', 'job-1', 'pro-1', 5000, 'sent', '2026-12-01'),
            ('bid-2', 'job-2', 'pro-2', 7000, 'accepted', '2026-11-01')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO bookings (id, source_type, source_id, quick_job_id, homeowner_id,
       pro_id, amount_cents, status, created_at)
     VALUES ('bk-2', 'quick_job', 'bid-2', 'job-2', 'owner-1', 'pro-2', 7000,
       'completed', '2026-11-02')`,
  ).run()
  return { owner, pro, awarded }
}

async function get(router: any, db: any, pathName: string, headers: any) {
  const res = await router.request(pathName, { headers }, envOf(db) as any, ctx as any)
  return { status: res.status, body: await res.json() as any }
}

test('p409 open feed: no exact address, no point, job otherwise intact', async () => {
  const { sqlite, db } = openDb()
  const { pro, awarded } = await seed(sqlite)
  for (const headers of [pro, awarded]) {
    const { status, body } = await get(quickJobsRouter, db, '/quick-jobs', headers)
    assert.equal(status, 200)
    assert.deepEqual(body.quick_jobs, [])
    assert.ok(!JSON.stringify(body).includes('Private Street'))
  }
  // Feed closed, and
  // the stored row is untouched (nothing deleted or blanked in the DB).
  const row = sqlite.prepare('SELECT address, lat, lng FROM quick_jobs WHERE id = ?').get('job-1') as any
  assert.equal(row.address, STREET)
  assert.equal(row.lat, 41.83)
})

test('p409 owner keeps the address; non-owner bids read is 403; own bids carry none', async () => {
  const { sqlite, db } = openDb()
  const { owner, pro } = await seed(sqlite)
  const mine = await get(quickJobsRouter, db, '/quick-jobs/mine', owner)
  assert.equal(mine.status, 200)
  assert.equal(mine.body.quick_jobs.find((j: any) => j.id === 'job-1').address, STREET)
  const bids = await get(quickJobsRouter, db, '/quick-jobs/job-1/bids', owner)
  assert.equal(bids.status, 200)
  assert.equal(bids.body.quick_job.address, STREET)

  const forbidden = await get(quickJobsRouter, db, '/quick-jobs/job-1/bids', pro)
  assert.equal(forbidden.status, 403)
  assert.ok(!JSON.stringify(forbidden.body).includes('Private Street'))

  const myBids = await get(quickJobsRouter, db, '/quick-jobs/bids/mine', pro)
  assert.equal(myBids.status, 200)
  assert.deepEqual(myBids.body.bids.map((b: any) => b.id), ['bid-1'])
  assert.ok(!('address' in myBids.body.bids[0]))
  assert.ok(!JSON.stringify(myBids.body).includes('Private Street'))
})

test('p409 awarded pro keeps the address only through their own booking', async () => {
  const { sqlite, db } = openDb()
  const { owner, pro, awarded } = await seed(sqlite)
  const theirs = await get(bookingsRouter, db, '/bookings', awarded)
  assert.equal(theirs.status, 200)
  assert.deepEqual(theirs.body.bookings.map((b: any) => b.id), ['bk-2'])
  assert.equal(theirs.body.bookings[0].address, AWARDED_STREET)
  const paged = await get(bookingsRouter, db, '/bookings?limit=10', awarded)
  assert.equal(paged.body.bookings[0].address, AWARDED_STREET)
  const owners = await get(bookingsRouter, db, '/bookings', owner)
  assert.equal(owners.body.bookings[0].address, AWARDED_STREET)

  // The unawarded bidder has no booking and sees no street anywhere.
  const none = await get(bookingsRouter, db, '/bookings', pro)
  assert.equal(none.status, 200)
  assert.deepEqual(none.body.bookings, [])
  assert.ok(!JSON.stringify(none.body).includes('Street'))
  assert.ok(!JSON.stringify(none.body).includes('Lane'))
})

test('p409 writes stay 410', async () => {
  const { sqlite, db } = openDb()
  const { owner } = await seed(sqlite)
  const res = await quickJobsRouter.request('/quick-jobs', {
    method: 'POST',
    headers: { ...owner, 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: 'Plumbing' }),
  }, envOf(db) as any, ctx as any)
  assert.equal(res.status, 410)
})

test('p409 guard: alert wording carries no quick job address; admin doors stay permission-gated', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const notify = readFileSync(path.join(here, 'services/notify.ts'), 'utf8')
  const quickjobs = readFileSync(path.join(here, 'routes/quickjobs.ts'), 'utf8')
  const admin = readFileSync(path.join(here, 'routes/admin.ts'), 'utf8')
  // No notification/email wording may interpolate a Quick Job address.
  assert.doesNotMatch(notify, /job\??\.address|job\.address/)
  assert.match(quickjobs, /address: null, lat: null, lng: null/)
  // The only other address-bearing Quick Jobs reads are the admin
  // moderation list/search, and both stay behind an admin permission.
  assert.match(admin, /adminRouter\.get\('\/quick-jobs', requireAdminPerm\('users'\)/)
  assert.match(admin, /adminRouter\.get\('\/search', requireAdminPerm\('search'\)/)
})
