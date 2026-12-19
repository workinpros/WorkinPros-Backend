// Simple Realtor reviews (p238, Gabriel Dec 9): only a real client can
// review. These tests run the real reviews router against a sqlite-backed
// D1 shim and prove the basic gates only: no accepted Request = no review,
// one-sided confirm = no review, both confirmed = review works, a second
// review is blocked, and a non-participant is blocked. No flagging system.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { reviewsRouter } from './routes/reviews'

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
    CREATE TABLE realtor_consult_requests (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, homeowner_id TEXT NOT NULL,
      requested_at TEXT NOT NULL, note TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT, updated_at TEXT,
      reminder_sent_at TEXT, interest TEXT, listing_id TEXT,
      homeowner_confirmed_at TEXT, realtor_confirmed_at TEXT
    );
    CREATE TABLE realtor_reviews (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
      realtor_id TEXT NOT NULL, homeowner_id TEXT NOT NULL,
      rating INTEGER NOT NULL, comment TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, brokerage TEXT, areas_served TEXT,
      visibility TEXT NOT NULL DEFAULT 'hidden'
    , visibility_chosen_at TEXT);
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plan TEXT,
      status TEXT, current_period_end TEXT, stripe_subscription_id TEXT,
      source TEXT, external_id TEXT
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


async function hit(path: string, token: string | null, env: object, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', 'Bearer ' + token)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  return reviewsRouter.request(path, { ...init, headers }, env as any)
}

function post(body: object = {}) {
  return { method: 'POST', body: JSON.stringify(body) }
}

async function world() {
  const { sqlite, db } = openDb()
  const homeowner = await actor(sqlite, 'owner-1', 'homeowner')
  const stranger = await actor(sqlite, 'owner-2', 'homeowner')
  const realtor = await actor(sqlite, 'realtor-1', 'realtor')
  // #87: the public reviews door follows the listed gate, so the fixture
  // Realtor is a listed one — live profile, setup complete, paying.
  sqlite.prepare(
    "INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility) VALUES ('realtor-1', 'Smoke Realty', '[\"Providence, RI\"]', 'live')",
  ).run()
  sqlite.prepare(
    "INSERT INTO subscriptions (id, user_id, plan, status, current_period_end, stripe_subscription_id, source) VALUES ('subm_1', 'realtor-1', 'realtor_monthly', 'active', ?, 'sub_1Listed87', 'stripe')",
  ).run(FUTURE)
  const env = { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
  const add = (id: string, status: string, listing: string | null = null) =>
    sqlite.prepare(
      "INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, status, interest, listing_id, created_at) VALUES (?, 'realtor-1', 'owner-1', '2026-12-01T00:00:00.000Z', ?, 'buy', ?, '2026-12-01T00:00:00.000Z')",
    ).run(id, status, listing)
  return { sqlite, env, homeowner, stranger, realtor, add }
}

test('no accepted request means no confirm and no review', async () => {
  const w = await world()
  w.add('pending-1', 'pending')
  assert.equal((await hit('/realtor-requests/pending-1/confirm', w.homeowner, w.env, post())).status, 409)
  assert.equal((await hit('/realtor-requests/pending-1/review', w.homeowner, w.env, post({ rating: 5 }))).status, 409)
  assert.equal((await hit('/realtor-requests/missing/review', w.homeowner, w.env, post({ rating: 5 }))).status, 404)
  // States only carry accepted requests.
  const states = (await (await hit('/me/realtor-review-states', w.homeowner, w.env)).json()) as any
  assert.deepEqual(states.states, [])
})

test('one-sided confirm is not enough to review', async () => {
  const w = await world()
  w.add('req-1', 'accepted')
  assert.equal((await hit('/realtor-requests/req-1/confirm', w.homeowner, w.env, post())).status, 200)
  assert.equal((await hit('/realtor-requests/req-1/review', w.homeowner, w.env, post({ rating: 5 }))).status, 409)
})

test('both confirmed: one review works, shows publicly, second is blocked', async () => {
  const w = await world()
  // An accepted showing request (listing attached) works the same way.
  w.add('req-1', 'accepted', 'listing-1')
  assert.equal((await hit('/realtor-requests/req-1/confirm', w.homeowner, w.env, post())).status, 200)
  const confirmed = (await (await hit('/realtor-requests/req-1/confirm', w.realtor, w.env, post())).json()) as any
  assert.equal(confirmed.state.homeowner_confirmed, true)
  assert.equal(confirmed.state.realtor_confirmed, true)
  const res = await hit('/realtor-requests/req-1/review', w.homeowner, w.env, post({ rating: 5, comment: 'Great to work with' }))
  assert.equal(res.status, 201)
  assert.equal((await hit('/realtor-requests/req-1/review', w.homeowner, w.env, post({ rating: 1 }))).status, 409)
  const pub = (await (await hit('/realtors/realtor-1/reviews', null, w.env)).json()) as any
  assert.equal(pub.count, 1)
  assert.equal(pub.average, 5)
  assert.equal(pub.reviews[0].comment, 'Great to work with')
  assert.equal('verified' in pub, false)
})

test('non-participants and the realtor cannot review; signed out is refused', async () => {
  const w = await world()
  w.add('req-1', 'accepted')
  await hit('/realtor-requests/req-1/confirm', w.homeowner, w.env, post())
  await hit('/realtor-requests/req-1/confirm', w.realtor, w.env, post())
  assert.equal((await hit('/realtor-requests/req-1/confirm', w.stranger, w.env, post())).status, 403)
  assert.equal((await hit('/realtor-requests/req-1/review', w.stranger, w.env, post({ rating: 5 }))).status, 403)
  assert.equal((await hit('/realtor-requests/req-1/review', w.realtor, w.env, post({ rating: 5 }))).status, 403)
  assert.notEqual((await hit('/realtor-requests/req-1/review', null, w.env, post({ rating: 5 }))).status, 201)
  const n = w.sqlite.prepare('SELECT COUNT(*) AS n FROM realtor_reviews').get() as any
  assert.equal(n.n, 0)
})

test('#87: a hidden Realtor has no public reviews door', async () => {
  const w = await world()
  w.add('req-1', 'accepted')
  await hit('/realtor-requests/req-1/confirm', w.homeowner, w.env, post())
  await hit('/realtor-requests/req-1/confirm', w.realtor, w.env, post())
  assert.equal((await hit('/realtor-requests/req-1/review', w.homeowner, w.env, post({ rating: 5 }))).status, 201)
  w.sqlite.prepare("UPDATE realtor_profiles SET visibility = 'hidden' WHERE user_id = 'realtor-1'").run()
  assert.equal((await hit('/realtors/realtor-1/reviews', null, w.env)).status, 404)
})

test('no reviews yet means no fake stars', async () => {
  const w = await world()
  const pub = (await (await hit('/realtors/realtor-1/reviews', null, w.env)).json()) as any
  assert.equal(pub.count, 0)
  assert.equal(pub.average, null)
  assert.deepEqual(pub.reviews, [])
})
