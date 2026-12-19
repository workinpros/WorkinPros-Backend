// p406: Realtor profile photo ownership + Quick Jobs writes retired.
// Route-level, in-memory D1. Realtor: a changed photo_key/banner_key must
// be the caller's own profile/portfolio upload (the Pro PATCH check), an
// unchanged legacy key never blocks a save, clearing still works.
// Quick Jobs: every write door is a plain 410 and changes no row, reads
// and historical records stay, a cancelled historical booking does not
// reopen the job, and Junk It (separate router/tables/purpose) still
// writes fine.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { realtorsRouter } from './routes/realtors'
import { quickJobsRouter } from './routes/quickjobs'
import { bookingsRouter } from './routes/bookings'
import { junkItRouter } from './routes/junkIt'
import { filesRouter } from './routes/files'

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
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, headline TEXT, bio TEXT, brokerage TEXT,
      specialties TEXT, areas_served TEXT, years_experience REAL,
      languages TEXT, photo_key TEXT, contact TEXT,
      visibility TEXT NOT NULL DEFAULT 'hidden', banner_key TEXT,
      website TEXT, public_email TEXT, public_phone TEXT, show_phone INTEGER,
      areas_geo TEXT, deals_closed_before INTEGER,
      view_count INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT
    , visibility_chosen_at TEXT);
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT,
      service_area_zip TEXT, service_radius_mi INTEGER, bio TEXT,
      logo_key TEXT, banner_key TEXT, visibility TEXT, created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE media (
      id TEXT, key TEXT, owner_id TEXT, mime TEXT, size INTEGER, purpose TEXT
    );
    CREATE TABLE transactions (id TEXT PRIMARY KEY, realtor_id TEXT, status TEXT);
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
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, project_id TEXT,
      quick_job_id TEXT, junk_it_id TEXT, homeowner_id TEXT, pro_id TEXT,
      amount_cents INTEGER, scheduled_at TEXT, status TEXT, cancel_reason TEXT,
      completed_at TEXT, pro_marked_done_at TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY, user_id TEXT, type TEXT, payload TEXT,
      read_at TEXT, created_at TEXT
    );
    CREATE TABLE notification_preferences (
      user_id TEXT PRIMARY KEY, matrix TEXT, updated_at TEXT
    );
    CREATE TABLE junk_it_pro_preferences (
      user_id TEXT PRIMARY KEY, search_zip TEXT, radius_mi INTEGER, sort TEXT,
      lat REAL, lng REAL, updated_at TEXT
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
  const raw = 'p406-' + id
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

function media(sqlite: DatabaseSync, key: string, owner: string, purpose: string) {
  sqlite.prepare(
    "INSERT INTO media (id, key, owner_id, mime, size, purpose) VALUES (?, ?, ?, 'image/jpeg', 100, ?)",
  ).run('m-' + key, key, owner, purpose)
}

function row(sqlite: DatabaseSync, sql: string, ...args: SQLInputValue[]) {
  return sqlite.prepare(sql).get(...args) as any
}

async function patchRealtor(db: any, headers: any, body: unknown) {
  return realtorsRouter.request('/me/realtor-profile', {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, envOf(db) as any, ctx as any)
}

test('p406 realtor: own profile and portfolio photos save', async () => {
  const { sqlite, db } = openDb()
  const h = await actor(sqlite, 'realtor-1', 'realtor')
  media(sqlite, 'mine-photo.jpg', 'realtor-1', 'profile')
  media(sqlite, 'mine-banner.jpg', 'realtor-1', 'portfolio')
  const res = await patchRealtor(db, h, {
    headline: 'Hello', photo_key: 'mine-photo.jpg', banner_key: 'mine-banner.jpg',
  })
  assert.equal(res.status, 200)
  const p = row(sqlite, 'SELECT * FROM realtor_profiles WHERE user_id = ?', 'realtor-1')
  assert.equal(p.photo_key, 'mine-photo.jpg')
  assert.equal(p.banner_key, 'mine-banner.jpg')
  assert.equal(p.headline, 'Hello')
})

test('p406 realtor: another user key, missing key, and wrong purpose are rejected whole', async () => {
  const { sqlite, db } = openDb()
  const h = await actor(sqlite, 'realtor-1', 'realtor')
  await actor(sqlite, 'someone-else', 'realtor')
  sqlite.prepare(
    "INSERT INTO realtor_profiles (user_id, headline, visibility) VALUES ('realtor-1', 'Before', 'hidden')",
  ).run()
  media(sqlite, 'theirs.jpg', 'someone-else', 'profile')
  media(sqlite, 'my-chat.jpg', 'realtor-1', 'chat')

  for (const body of [
    { headline: 'After', photo_key: 'theirs.jpg' },
    { headline: 'After', banner_key: 'theirs.jpg' },
    { headline: 'After', photo_key: 'no-such-upload.jpg' },
    { headline: 'After', photo_key: 'my-chat.jpg' },
  ]) {
    const res = await patchRealtor(db, h, body)
    assert.equal(res.status, 400, JSON.stringify(body))
    // Nothing in the refused save lands, not even the harmless field.
    const p = row(sqlite, 'SELECT * FROM realtor_profiles WHERE user_id = ?', 'realtor-1')
    assert.equal(p.headline, 'Before')
    assert.equal(p.photo_key, null)
    assert.equal(p.banner_key, null)
  }
})

test('p406 realtor: unchanged legacy keys never block a save, clearing is preserved', async () => {
  const { sqlite, db } = openDb()
  const h = await actor(sqlite, 'realtor-1', 'realtor')
  // Legacy keys from before media rows existed: no media row at all.
  sqlite.prepare(
    `INSERT INTO realtor_profiles (user_id, headline, photo_key, banner_key, visibility)
     VALUES ('realtor-1', 'Before', 'legacy-photo.jpg', 'legacy-banner.jpg', 'hidden')`,
  ).run()

  // Other fields alone, the app's normal main save.
  assert.equal((await patchRealtor(db, h, { headline: 'One' })).status, 200)
  // A client that resends both existing keys with the edit.
  assert.equal((await patchRealtor(db, h, {
    headline: 'Two', photo_key: 'legacy-photo.jpg', banner_key: 'legacy-banner.jpg',
  })).status, 200)
  // Changing one photo for real while the other legacy key rides along.
  media(sqlite, 'fresh.jpg', 'realtor-1', 'profile')
  assert.equal((await patchRealtor(db, h, {
    photo_key: 'fresh.jpg', banner_key: 'legacy-banner.jpg',
  })).status, 200)
  // But the legacy banner cannot be moved into the photo field unchecked.
  assert.equal((await patchRealtor(db, h, { photo_key: 'legacy-banner.jpg' })).status, 400)

  let p = row(sqlite, 'SELECT * FROM realtor_profiles WHERE user_id = ?', 'realtor-1')
  assert.equal(p.headline, 'Two')
  assert.equal(p.photo_key, 'fresh.jpg')
  assert.equal(p.banner_key, 'legacy-banner.jpg')

  // Clearing keeps its old meaning: null stores null, '' stores ''.
  assert.equal((await patchRealtor(db, h, { photo_key: null, banner_key: '' })).status, 200)
  p = row(sqlite, 'SELECT * FROM realtor_profiles WHERE user_id = ?', 'realtor-1')
  assert.equal(p.photo_key, null)
  assert.equal(p.banner_key, '')
})

async function seedQuickJob(sqlite: DatabaseSync) {
  const owner = await actor(sqlite, 'owner-1', 'homeowner')
  const pro = await actor(sqlite, 'pro-1', 'pro')
  sqlite.prepare('UPDATE users SET lat = 41.83, lng = -71.4 WHERE id = ?').run('pro-1')
  sqlite.prepare(
    `INSERT INTO pro_profiles (user_id, business_name, categories, service_radius_mi, visibility)
     VALUES ('pro-1', 'Pro Co', '["Plumbing"]', 25, 'live')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO quick_jobs (id, owner_id, category, description, photo_keys,
       preferred_date, address, lat, lng, status, created_at)
     VALUES ('job-1', 'owner-1', 'Plumbing', 'Fix it', '[]', '2026-12-20',
       '1 Private Street', 41.83, -71.4, 'open', '2026-12-01')`,
  ).run()
  sqlite.prepare(
    `INSERT INTO quick_job_bids (id, quick_job_id, pro_id, amount_cents, status, created_at)
     VALUES ('bid-1', 'job-1', 'pro-1', 5000, 'sent', '2026-12-01')`,
  ).run()
  return { owner, pro }
}

test('p406 quick jobs: every write is 410 and no row changes', async () => {
  const { sqlite, db } = openDb()
  const { owner, pro } = await seedQuickJob(sqlite)
  const json = (headers: any, body: unknown) => ({
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const writes: [string, RequestInit][] = [
    ['/quick-jobs', { method: 'POST', ...json(owner, { category: 'Plumbing', photo_keys: ['x.jpg'], address: '1 Main St', preferred_date: '2026-12-20' }) }],
    ['/quick-jobs/job-1', { method: 'PATCH', ...json(owner, { description: 'Changed' }) }],
    ['/quick-jobs/job-1', { method: 'DELETE', headers: owner }],
    ['/quick-jobs/job-1/bids', { method: 'POST', ...json(pro, { amount_cents: 6000 }) }],
    ['/quick-job-bids/bid-1/accept', { method: 'POST', ...json(owner, {}) }],
    ['/quick-job-bids/bid-1/accept/confirm', { method: 'POST', ...json(owner, {}) }],
    // A made-up write path under the retired tree is closed too.
    ['/quick-jobs/job-1/anything', { method: 'PUT', ...json(owner, {}) }],
  ]
  for (const [pathName, init] of writes) {
    const res = await quickJobsRouter.request(pathName, init, envOf(db) as any, ctx as any)
    assert.equal(res.status, 410, init.method + ' ' + pathName)
    assert.match(String((await res.json() as any).error), /Quick Jobs are retired/)
  }
  // The historical record is exactly as seeded: no edit, no deletion, no
  // new bid or booking, no notification.
  const job = row(sqlite, 'SELECT * FROM quick_jobs WHERE id = ?', 'job-1')
  assert.equal(job.description, 'Fix it')
  assert.equal(job.status, 'open')
  assert.equal(row(sqlite, 'SELECT COUNT(*) n FROM quick_jobs').n, 1)
  assert.equal(row(sqlite, 'SELECT COUNT(*) n FROM quick_job_bids').n, 1)
  assert.equal(row(sqlite, 'SELECT status FROM quick_job_bids WHERE id = ?', 'bid-1').status, 'sent')
  assert.equal(row(sqlite, 'SELECT COUNT(*) n FROM bookings').n, 0)
  assert.equal(row(sqlite, 'SELECT COUNT(*) n FROM notifications').n, 0)
})

test('p406 quick jobs: historical reads still work', async () => {
  const { sqlite, db } = openDb()
  const { owner, pro } = await seedQuickJob(sqlite)
  const get = async (pathName: string, headers: any) => {
    const res = await quickJobsRouter.request(pathName, { headers }, envOf(db) as any, ctx as any)
    assert.equal(res.status, 200, pathName)
    return res.json() as Promise<any>
  }
  const feed = await get('/quick-jobs', pro)
  assert.deepEqual(feed.quick_jobs, [], 'Dec 16: open feed closed; own history below still works')
  const mine = await get('/quick-jobs/mine', owner)
  assert.deepEqual(mine.quick_jobs.map((j: any) => j.id), ['job-1'])
  const bids = await get('/quick-jobs/job-1/bids', owner)
  assert.deepEqual(bids.bids.map((b: any) => b.id), ['bid-1'])
  const myBids = await get('/quick-jobs/bids/mine', pro)
  assert.deepEqual(myBids.bids.map((b: any) => b.id), ['bid-1'])
})

test('p406 quick jobs: cancelling a historical booking does not reopen the job', async () => {
  const { sqlite, db } = openDb()
  const { owner } = await seedQuickJob(sqlite)
  sqlite.prepare("UPDATE quick_jobs SET status = 'awarded' WHERE id = 'job-1'").run()
  sqlite.prepare("UPDATE quick_job_bids SET status = 'accepted' WHERE id = 'bid-1'").run()
  sqlite.prepare(
    `INSERT INTO bookings (id, source_type, source_id, quick_job_id, homeowner_id,
       pro_id, amount_cents, status, created_at)
     VALUES ('bk-1', 'quick_job', 'bid-1', 'job-1', 'owner-1', 'pro-1', 5000,
       'confirmed', '2026-12-01')`,
  ).run()
  const res = await bookingsRouter.request('/bookings/bk-1/cancel', {
    method: 'POST',
    headers: { ...owner, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'No longer needed' }),
  }, envOf(db) as any, ctx as any)
  assert.equal(res.status, 200)
  // The booking itself cancels and the pro is told, as always.
  assert.equal(row(sqlite, 'SELECT status FROM bookings WHERE id = ?', 'bk-1').status, 'cancelled')
  assert.equal(
    row(sqlite, "SELECT COUNT(*) n FROM notifications WHERE type = 'booking_cancelled'").n, 1,
  )
  // The retired job does not go back on a board that no longer exists.
  assert.equal(row(sqlite, 'SELECT status FROM quick_jobs WHERE id = ?', 'job-1').status, 'awarded')
  assert.equal(row(sqlite, 'SELECT status FROM quick_job_bids WHERE id = ?', 'bid-1').status, 'accepted')
  assert.equal(
    row(sqlite, "SELECT COUNT(*) n FROM notifications WHERE type = 'quick_job_reopened'").n, 0,
  )
})

test('p406 junk it is separate and unaffected; quick_job uploads are closed', async () => {
  const { sqlite, db } = openDb()
  const { pro } = await seedQuickJob(sqlite)
  // A real Junk It write still lands in its own table.
  const prefs = await junkItRouter.request('/junk-it/preferences', {
    method: 'PUT',
    headers: { ...pro, 'Content-Type': 'application/json' },
    body: JSON.stringify({ radius_mi: 50, sort: 'newest' }),
  }, envOf(db) as any, ctx as any)
  assert.equal(prefs.status, 200)
  const saved = row(sqlite, 'SELECT * FROM junk_it_pro_preferences WHERE user_id = ?', 'pro-1')
  assert.equal(saved.radius_mi, 50)
  assert.equal(saved.sort, 'newest')

  // Upload purposes: quick_job is refused, junk_it is still a real purpose
  // (it gets past the purpose check to the missing-file check).
  const upload = async (purpose: string) => {
    const form = new FormData()
    form.set('purpose', purpose)
    return filesRouter.request('/', { method: 'POST', headers: pro, body: form },
      envOf(db) as any, ctx as any)
  }
  const retired = await upload('quick_job')
  assert.equal(retired.status, 400)
  assert.match(String((await retired.json() as any).error), /Invalid upload purpose/)
  const junk = await upload('junk_it')
  assert.equal(junk.status, 400)
  assert.match(String((await junk.json() as any).error), /No file provided/)
})

test('p406 guard: no route reopens a quick job; moderation doors stay', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const bookings = readFileSync(path.join(here, 'routes/bookings.ts'), 'utf8')
  const admin = readFileSync(path.join(here, 'routes/admin.ts'), 'utf8')
  const quickjobs = readFileSync(path.join(here, 'routes/quickjobs.ts'), 'utf8')
  assert.doesNotMatch(bookings, /reopenQuickJobAfterCancel/)
  assert.doesNotMatch(admin, /reopenQuickJobAfterCancel/)
  // Normal projects still reopen after a cancelled quote booking.
  assert.match(bookings, /reopenProjectAfterCancel/)
  assert.match(admin, /reopenProjectAfterCancel/)
  // Admin can still see and cancel a historical job.
  assert.match(admin, /adminListQuickJobs/)
  assert.match(admin, /adminCancelQuickJob/)
  // The write handlers themselves are gone, not shadowed dead code.
  assert.doesNotMatch(quickjobs, /createQuickJob|createBid|awardBidTx|deleteQuickJobCascade|updateQuickJob/)
})
