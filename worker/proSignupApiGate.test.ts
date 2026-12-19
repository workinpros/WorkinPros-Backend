// Request-level coverage for the new-Pro signup payment check on bookings,
// schedule mutations, and message reads. Flag 0 Pros keep the previous access,
// including lapsed reads when Stripe is live.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { bookingsRouter } from './routes/bookings'
import { messagesRouter } from './routes/messages'
import { reviewsRouter } from './routes/reviews'
import { PRO_SIGNUP_PAYMENT_MESSAGE } from './services/proSignupPayment'

const FUTURE = '2099-01-01T00:00:00.000Z'

/** D1 repeats `?1`. node:sqlite wants that as a numbered binding object. */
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
      return {
        bind(...args: SQLInputValue[]) {
          const bound = sqliteArgs(sql, args)
          return {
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
          }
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
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      email TEXT NOT NULL,
      full_name TEXT,
      phone TEXT,
      avatar_key TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      address TEXT,
      lat REAL,
      lng REAL,
      pro_signup_payment_required INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at TEXT, created_at TEXT
    );
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      plan TEXT NOT NULL,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      status TEXT NOT NULL,
      current_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY,
      homeowner_id TEXT NOT NULL,
      pro_id TEXT NOT NULL,
      status TEXT NOT NULL,
      scheduled_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      completed_at TEXT,
      project_id TEXT,
      quick_job_id TEXT,
      junk_it_id TEXT,
      source_type TEXT,
      source_id TEXT,
      pro_marked_done_at TEXT,
      cancel_reason TEXT
    );
    CREATE TABLE junk_it_requests (
      id TEXT PRIMARY KEY, description TEXT, address TEXT
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, title TEXT, category TEXT, address TEXT, description TEXT
    );
    CREATE TABLE quick_jobs (
      id TEXT PRIMARY KEY, category TEXT, address TEXT, description TEXT, lat REAL, lng REAL
    );
    CREATE TABLE pro_profiles (
      user_id TEXT PRIMARY KEY, business_name TEXT, logo_key TEXT, verified_status TEXT, service_area_zip TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, photo_key TEXT, verified_status TEXT
    , visibility_chosen_at TEXT);
    CREATE TABLE pro_availability (
      pro_id TEXT PRIMARY KEY, slots TEXT, updated_at TEXT
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      participant_a TEXT NOT NULL,
      participant_b TEXT NOT NULL,
      project_id TEXT,
      booking_id TEXT,
      last_message_at TEXT,
      created_at TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      body TEXT,
      read_at TEXT,
      created_at TEXT,
      attachment_key TEXT,
      attachment_mime TEXT,
      attachment_name TEXT
    );
    CREATE TABLE reviews (
      id TEXT PRIMARY KEY,
      booking_id TEXT,
      author_id TEXT,
      target_id TEXT,
      direction TEXT,
      is_published INTEGER,
      published_at TEXT
    );
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      type TEXT,
      payload TEXT,
      read_at TEXT
    );
    CREATE TABLE notification_preferences (
      user_id TEXT PRIMARY KEY,
      matrix TEXT,
      updated_at TEXT
    );
  `)
  return { sqlite, db: d1(sqlite) }
}

async function actor(
  sqlite: DatabaseSync,
  spec: { id: string; role: string; flag?: number; subStatus?: string | null },
) {
  const token = `tok_${spec.id}`
  sqlite.prepare(
    `INSERT INTO users (id, role, email, full_name, status, pro_signup_payment_required)
     VALUES (?, ?, ?, ?, 'active', ?)`,
  ).run(spec.id, spec.role, `${spec.id}@example.com`, spec.id, spec.flag ?? 0)
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
  ).run(`sess_${spec.id}`, spec.id, await hashToken(token), FUTURE)
  if (spec.subStatus) {
    sqlite.prepare(
      `INSERT INTO subscriptions (id, user_id, plan, stripe_subscription_id, status, current_period_end)
       VALUES (?, ?, 'pro', ?, ?, ?)`,
    ).run(`subrow_${spec.id}`, spec.id, `sub_${spec.id}`, spec.subStatus, FUTURE)
  }
  return token
}

function envOf(db: ReturnType<typeof d1>, extra: Record<string, string> = {}) {
  return {
    DB: db,
    WORKER_ENV: 'local',
    PUBLIC_ORIGIN: 'https://www.workinpros.com',
    ...extra,
  }
}

async function hit(
  router: { request: (input: string, init?: RequestInit, env?: object) => Promise<Response> | Response },
  path: string,
  token: string,
  env: object,
  init: RequestInit = {},
) {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  return router.request(path, { ...init, headers }, env)
}

const PROTECTED: { router: 'bookings' | 'messages' | 'reviews'; method: string; path: string; body?: string }[] = [
  { router: 'bookings', method: 'GET', path: '/bookings' },
  { router: 'bookings', method: 'GET', path: '/bookings/job-1' },
  { router: 'bookings', method: 'GET', path: '/bookings/job-1/payment' },
  { router: 'bookings', method: 'PATCH', path: '/bookings/job-1/reschedule', body: JSON.stringify({ scheduled_at: FUTURE }) },
  { router: 'bookings', method: 'POST', path: '/bookings/job-1/start' },
  { router: 'bookings', method: 'POST', path: '/bookings/job-1/finish' },
  { router: 'bookings', method: 'POST', path: '/bookings/job-1/cancel', body: JSON.stringify({ reason: 'no' }) },
  { router: 'bookings', method: 'GET', path: '/pro/availability' },
  { router: 'bookings', method: 'PUT', path: '/pro/availability', body: JSON.stringify({ slots: { Mon: ['09:00'] } }) },
  { router: 'messages', method: 'GET', path: '/conversations' },
  { router: 'messages', method: 'GET', path: '/conversations/thread-1/messages' },
  { router: 'messages', method: 'GET', path: '/conversations/thread-1/peer' },
  { router: 'messages', method: 'POST', path: '/conversations/thread-1/read' },
  { router: 'reviews', method: 'GET', path: '/reviews/pending' },
  { router: 'reviews', method: 'POST', path: '/bookings/job-1/review', body: JSON.stringify({ rating: 5 }) },
]

function routers() {
  return { bookings: bookingsRouter, messages: messagesRouter, reviews: reviewsRouter }
}

function seedJob(sqlite: DatabaseSync) {
  sqlite.prepare(
    `INSERT INTO bookings (id, homeowner_id, pro_id, status, scheduled_at, created_at, updated_at)
     VALUES ('job-1', 'owner-1', 'pro-1', 'confirmed', ?, ?, ?)`,
  ).run(FUTURE, FUTURE, FUTURE)
  sqlite.prepare(
    `INSERT INTO conversations (id, participant_a, participant_b, booking_id, last_message_at, created_at)
     VALUES ('thread-1', 'pro-1', 'owner-1', 'job-1', ?, ?)`,
  ).run(FUTURE, FUTURE)
  sqlite.prepare(
    `INSERT INTO messages (id, conversation_id, sender_id, body, created_at)
     VALUES ('msg-1', 'thread-1', 'owner-1', 'see you Tuesday', ?)`,
  ).run(FUTURE)
}

test('new unpaid Pro is rejected on booking, schedule, and message-read APIs', async () => {
  const { sqlite, db } = openDb()
  const token = await actor(sqlite, { id: 'pro-1', role: 'pro', flag: 1 })
  await actor(sqlite, { id: 'owner-1', role: 'homeowner' })
  seedJob(sqlite)
  const env = envOf(db)
  const map = routers()
  for (const route of PROTECTED) {
    const res = await hit(map[route.router], route.path, token, env, {
      method: route.method,
      body: route.body,
    })
    assert.equal(res.status, 402, `${route.method} ${route.path}`)
    const body = await res.json() as { subscription_required?: boolean; signup_payment_required?: boolean; error?: string }
    assert.equal(body.subscription_required, true, route.path)
    assert.equal(body.signup_payment_required, true, route.path)
    assert.equal(body.error, PRO_SIGNUP_PAYMENT_MESSAGE, route.path)
  }
  const status = sqlite.prepare('SELECT status FROM bookings WHERE id = ?').get('job-1') as { status: string }
  assert.equal(status.status, 'confirmed')
  const flag = sqlite.prepare('SELECT pro_signup_payment_required AS flag FROM users WHERE id = ?').get('pro-1') as { flag: number }
  assert.equal(flag.flag, 1)
})

test('flag 0 Pro keeps booking and message access, including a lapsed live subscription', async () => {
  const { sqlite, db } = openDb()
  const token = await actor(sqlite, { id: 'pro-1', role: 'pro', flag: 0, subStatus: 'past_due' })
  await actor(sqlite, { id: 'owner-1', role: 'homeowner' })
  seedJob(sqlite)
  const env = envOf(db, { STRIPE_SECRET_KEY: 'sk_test_existing_pro' })
  const list = await hit(bookingsRouter, '/bookings', token, env)
  assert.equal(list.status, 200)
  const listed = await list.json() as { bookings: { id: string }[] }
  assert.equal(listed.bookings.length, 1)
  assert.equal(listed.bookings[0].id, 'job-1')

  const avail = await hit(bookingsRouter, '/pro/availability', token, env)
  assert.equal(avail.status, 200)

  const saved = await hit(bookingsRouter, '/pro/availability', token, env, {
    method: 'PUT',
    body: JSON.stringify({ slots: { Mon: ['09:00'] } }),
  })
  assert.equal(saved.status, 200)

  const started = await hit(bookingsRouter, '/bookings/job-1/start', token, env, { method: 'POST' })
  assert.equal(started.status, 200)
  const finished = await hit(bookingsRouter, '/bookings/job-1/finish', token, env, { method: 'POST' })
  assert.equal(finished.status, 200)
  const history = await hit(messagesRouter, '/conversations/thread-1/messages', token, env)
  assert.equal(history.status, 200)
  const thread = await history.json() as { messages: { body: string }[] }
  assert.equal(thread.messages[0].body, 'see you Tuesday')
  const read = await hit(messagesRouter, '/conversations/thread-1/read', token, env, { method: 'POST' })
  assert.equal(read.status, 200)
  const pending = await hit(reviewsRouter, '/reviews/pending', token, env)
  assert.equal(pending.status, 200)

  const send = await hit(messagesRouter, '/conversations', token, env, {
    method: 'POST',
    body: JSON.stringify({ user_id: 'owner-1' }),
  })
  assert.equal(send.status, 402)
  const sendBody = await send.json() as { signup_payment_required?: boolean; subscription_required?: boolean }
  assert.equal(sendBody.subscription_required, true)
  assert.equal(sendBody.signup_payment_required, undefined)
})

test('new Pro can use the same APIs once the subscription is active', async () => {
  const { sqlite, db } = openDb()
  const token = await actor(sqlite, { id: 'pro-1', role: 'pro', flag: 1, subStatus: 'active' })
  await actor(sqlite, { id: 'owner-1', role: 'homeowner' })
  seedJob(sqlite)
  const env = envOf(db)
  const list = await hit(bookingsRouter, '/bookings', token, env)
  assert.equal(list.status, 200)
  const flag = sqlite.prepare('SELECT pro_signup_payment_required AS flag FROM users WHERE id = ?').get('pro-1') as { flag: number }
  assert.equal(flag.flag, 0)
  const history = await hit(messagesRouter, '/conversations/thread-1/messages', token, env)
  assert.equal(history.status, 200)
  const thread = await history.json() as { messages: { body: string }[] }
  assert.equal(thread.messages[0].body, 'see you Tuesday')
  const started = await hit(bookingsRouter, '/bookings/job-1/start', token, env, { method: 'POST' })
  assert.equal(started.status, 200)
})

test('homeowners, realtors, and admins are not blocked by the Pro signup gate', async () => {
  const { sqlite, db } = openDb()
  await actor(sqlite, { id: 'pro-1', role: 'pro', flag: 1 })
  const owner = await actor(sqlite, { id: 'owner-1', role: 'homeowner' })
  const realtor = await actor(sqlite, { id: 'realtor-1', role: 'realtor' })
  const admin = await actor(sqlite, { id: 'admin-1', role: 'admin' })
  seedJob(sqlite)
  const env = envOf(db)

  const ownerList = await hit(bookingsRouter, '/bookings', owner, env)
  assert.equal(ownerList.status, 200)
  const ownerStart = await hit(bookingsRouter, '/bookings/job-1/start', owner, env, { method: 'POST' })
  assert.equal(ownerStart.status, 200)
  const ownerThread = await hit(messagesRouter, '/conversations/thread-1/messages', owner, env)
  assert.equal(ownerThread.status, 200)
  const ownerPending = await hit(reviewsRouter, '/reviews/pending', owner, env)
  assert.equal(ownerPending.status, 200)
  const ownerFinish = await hit(bookingsRouter, '/bookings/job-1/finish', owner, env, { method: 'POST' })
  assert.equal(ownerFinish.status, 403)

  const realtorThreads = await hit(messagesRouter, '/conversations', realtor, env)
  assert.equal(realtorThreads.status, 200)
  const realtorPending = await hit(reviewsRouter, '/reviews/pending', realtor, env)
  assert.equal(realtorPending.status, 200)

  const adminList = await hit(bookingsRouter, '/bookings', admin, env)
  assert.equal(adminList.status, 200)

  const proToken = 'tok_pro-1'
  const pay = await hit(bookingsRouter, '/bookings/job-1/pay', proToken, env, { method: 'POST' })
  assert.equal(pay.status, 403)
  const claim = await hit(bookingsRouter, '/bookings/job-1/claim', proToken, env)
  assert.equal(claim.status, 410)
  const complete = await hit(bookingsRouter, '/bookings/job-1/complete', proToken, env, { method: 'POST' })
  assert.equal(complete.status, 403)

  const publicReviews = await reviewsRouter.request('/pros/pro-1/reviews', { method: 'GET' }, env)
  assert.equal(publicReviews.status, 200)
})
