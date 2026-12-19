// Showing requests (p215): a Requests row can carry the listing it is
// about. These tests run the real realtors router against a sqlite-backed
// D1 shim and prove: a showing request creates with the listing attached,
// duplicate-pending protection blocks a second open request, accepting
// opens the pair's conversation, declining notifies the homeowner, list
// payloads carry the property, a pending showing request never reads as
// expired, and legacy payloads (interest only, no listing field) behave
// exactly as before.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { realtorsRouter } from './routes/realtors'
import { listHomeownerConsultRequests, listRealtorConsultRequests } from './db/queries'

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
    CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, plan TEXT NOT NULL,
      stripe_customer_id TEXT, stripe_subscription_id TEXT, status TEXT NOT NULL,
      current_period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT, source TEXT, external_id TEXT
    );
    CREATE TABLE realtor_profiles (
      user_id TEXT PRIMARY KEY, headline TEXT, brokerage TEXT, specialties TEXT,
      areas_served TEXT, years_experience REAL, photo_key TEXT,
      visibility TEXT NOT NULL DEFAULT 'live', bio TEXT
    , visibility_chosen_at TEXT);
    CREATE TABLE realtor_listings (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, title TEXT NOT NULL,
      subtitle TEXT, price_label TEXT, beds REAL, baths REAL, sqft INTEGER,
      status TEXT NOT NULL DEFAULT 'active', blurb TEXT, cover_key TEXT,
      sort INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE realtor_consult_requests (
      id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, homeowner_id TEXT NOT NULL,
      requested_at TEXT NOT NULL, note TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT, updated_at TEXT,
      reminder_sent_at TEXT, interest TEXT, listing_id TEXT
    );
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY, user_id TEXT, type TEXT, payload TEXT,
      read_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE notification_preferences (
      user_id TEXT PRIMARY KEY, matrix TEXT, updated_at TEXT
    );
    CREATE TABLE push_devices (
      id TEXT PRIMARY KEY, user_id TEXT, token TEXT, platform TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL,
      project_id TEXT, booking_id TEXT, last_message_at TEXT, created_at TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      body TEXT, read_at TEXT, created_at TEXT,
      attachment_key TEXT, attachment_mime TEXT, attachment_name TEXT
    );
    CREATE TABLE blocked_users (blocker_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (blocker_id, blocked_id));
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
  sqlite.prepare(
    "INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility) VALUES ('realtor-1', 'RI Realtor', 'Acme Realty', '[\"Providence, RI\"]', 'realtor.jpg', 'live')",
  ).run()
  sqlite.prepare(
    "INSERT INTO realtor_profiles (user_id, headline, brokerage, areas_served, photo_key, visibility) VALUES ('realtor-2', 'Other Realtor', 'Other Realty', '[\"Providence, RI\"]', 'other.jpg', 'live')",
  ).run()
  for (const id of ['realtor-1', 'realtor-2']) sqlite.prepare(
    "INSERT INTO subscriptions (id,user_id,plan,status,current_period_end) VALUES (?,?, 'realtor_yearly','active',?)",
  ).run('sub-' + id, id, FUTURE)
  sqlite.prepare(
    "INSERT INTO realtor_listings (id, realtor_id, title, price_label, status, cover_key) VALUES ('listing-1', 'realtor-1', '12 Oak St', '$450,000', 'active', 'oak.jpg')",
  ).run()
  sqlite.prepare(
    "INSERT INTO realtor_listings (id, realtor_id, title, price_label, status, cover_key) VALUES ('listing-2', 'realtor-2', '9 Pine Ave', '$300,000', 'active', 'pine.jpg')",
  ).run()
  sqlite.prepare(
    "INSERT INTO realtor_listings (id, realtor_id, title, price_label, status, cover_key) VALUES ('listing-3', 'realtor-1', '1 Sold Way', '$200,000', 'sold', 'sold.jpg')",
  ).run()
}

async function hit(
  path: string,
  token: string,
  env: object,
  init: RequestInit = {},
  ip = '10.0.0.1',
) {
  const headers = new Headers(init.headers)
  headers.set('Authorization', 'Bearer ' + token)
  headers.set('CF-Connecting-IP', ip)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  return realtorsRouter.request(path, { ...init, headers }, env as any)
}

function envOf(db: ReturnType<typeof d1>) {
  return { DB: db, WORKER_ENV: 'local', PUBLIC_ORIGIN: 'https://www.workinpros.com' }
}

async function world() {
  const { sqlite, db } = openDb()
  const homeowner = await actor(sqlite, 'owner-1', 'homeowner')
  const homeowner2 = await actor(sqlite, 'owner-2', 'homeowner')
  const realtor = await actor(sqlite, 'realtor-1', 'realtor')
  await actor(sqlite, 'realtor-2', 'realtor')
  seedWorld(sqlite)
  return { sqlite, db, env: envOf(db), homeowner, homeowner2, realtor }
}

test('showing request creates with the listing attached and notifies the realtor', async () => {
  const w = await world()
  const res = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-1', note: 'Saturday works for us' }),
  }, '10.0.1.1')
  assert.equal(res.status, 201)
  const body = (await res.json()) as any
  assert.ok(body.id)
  const row = w.sqlite.prepare('SELECT * FROM realtor_consult_requests WHERE id = ?').get(body.id) as any
  assert.equal(row.listing_id, 'listing-1')
  assert.equal(row.interest, null)
  assert.equal(row.status, 'pending')
  assert.equal(row.note, 'Saturday works for us')
  const notif = w.sqlite.prepare(
    "SELECT * FROM notifications WHERE user_id = 'realtor-1' AND type = 'realtor_consult_request'",
  ).get() as any
  assert.ok(notif, 'realtor was notified')
  const payload = JSON.parse(notif.payload)
  assert.equal(payload.listing_id, 'listing-1')
  assert.equal(payload.listing_title, '12 Oak St')
})

test('duplicate pending showing request is blocked, like any open request', async () => {
  const w = await world()
  const first = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-1' }),
  }, '10.0.2.1')
  assert.equal(first.status, 201)
  const second = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-1' }),
  }, '10.0.2.1')
  assert.equal(second.status, 409)
  // A plain Request from the same pair is also blocked while it is open.
  const third = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ interest: 'buy' }),
  }, '10.0.2.1')
  assert.equal(third.status, 409)
})

test('a listing that is not the realtor own active listing is rejected', async () => {
  const w = await world()
  const other = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-2' }),
  }, '10.0.3.1')
  assert.equal(other.status, 404)
  const sold = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-3' }),
  }, '10.0.3.2')
  assert.equal(sold.status, 404)
  const missing = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'nope' }),
  }, '10.0.3.3')
  assert.equal(missing.status, 404)
})

test('accepting a showing request opens the conversation and notifies the homeowner', async () => {
  const w = await world()
  const created = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-1' }),
  }, '10.0.4.1')
  const { id } = (await created.json()) as any
  const res = await hit('/me/realtor-consult-requests/' + id, w.realtor, w.env, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'accepted' }),
  }, '10.0.4.2')
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  assert.equal(body.status, 'accepted')
  assert.ok(body.conversation_id, 'accept returned a conversation')
  const conv = w.sqlite.prepare('SELECT * FROM conversations WHERE id = ?').get(body.conversation_id) as any
  assert.ok(conv)
  const pair = [conv.participant_a, conv.participant_b].sort()
  assert.deepEqual(pair, ['owner-1', 'realtor-1'])
  const notif = w.sqlite.prepare(
    "SELECT * FROM notifications WHERE user_id = 'owner-1' AND type = 'realtor_consult_accepted'",
  ).get() as any
  assert.ok(notif, 'homeowner was notified of the accept')
  // Audit #8 regression: the accept notification must carry the id of the
  // conversation it opened, so the homeowner's tap lands in that thread.
  const payload = JSON.parse(notif.payload)
  assert.equal(payload.conversation_id, body.conversation_id)
})

test('declining a showing request notifies the homeowner', async () => {
  const w = await world()
  const created = await hit('/realtors/realtor-1/consult-requests', w.homeowner2, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-1', note: 'Any morning' }),
  }, '10.0.5.1')
  const { id } = (await created.json()) as any
  const res = await hit('/me/realtor-consult-requests/' + id, w.realtor, w.env, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'declined' }),
  }, '10.0.5.2')
  assert.equal(res.status, 200)
  const notif = w.sqlite.prepare(
    "SELECT * FROM notifications WHERE user_id = 'owner-2' AND type = 'realtor_consult_declined'",
  ).get() as any
  assert.ok(notif, 'homeowner was notified of the decline')
  const convs = w.sqlite.prepare('SELECT COUNT(*) AS n FROM conversations').get() as any
  assert.equal(convs.n, 0, 'a decline opens no conversation')
})

test('a pending showing request never reads as expired', async () => {
  const w = await world()
  const created = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-1' }),
  }, '10.0.6.1')
  assert.equal(created.status, 201)
  const res = await hit('/me/consult-requests', w.homeowner, w.env, {}, '10.0.6.2')
  assert.equal(res.status, 200)
  const body = (await res.json()) as any
  assert.equal(body.requests.length, 1)
  assert.equal(body.requests[0].status, 'pending')
  assert.equal(body.requests[0].listing_id, 'listing-1')
  assert.equal(body.requests[0].listing_title, '12 Oak St')
})

test('list payloads carry the property; legacy rows carry nulls', async () => {
  const w = await world()
  // A legacy row written the old way: no listing column value at all.
  w.sqlite.prepare(
    "INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, note, status, interest) VALUES ('legacy-1', 'realtor-1', 'owner-2', '2026-12-01T00:00:00.000Z', NULL, 'accepted', 'buy')",
  ).run()
  const created = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ listing_id: 'listing-1' }),
  }, '10.0.7.1')
  assert.equal(created.status, 201)

  const forRealtor = await listRealtorConsultRequests(w.db as any, 'realtor-1')
  const showing = forRealtor.find((r: any) => r.listing_id === 'listing-1')
  assert.ok(showing)
  assert.equal(showing.listing_title, '12 Oak St')
  assert.equal(showing.listing_photo_key, 'oak.jpg')
  assert.equal(showing.listing_price_label, '$450,000')
  const legacy = forRealtor.find((r: any) => r.id === 'legacy-1')
  assert.ok(legacy)
  assert.equal(legacy.listing_id, null)
  assert.equal(legacy.listing_title, null)
  assert.equal(legacy.listing_photo_key, null)

  const forHomeowner = await listHomeownerConsultRequests(w.db as any, 'owner-1')
  assert.equal(forHomeowner.length, 1)
  assert.equal(forHomeowner[0].listing_title, '12 Oak St')
  assert.equal(forHomeowner[0].listing_photo_key, 'oak.jpg')
})

test('legacy payloads without the listing field still work', async () => {
  const w = await world()
  const res = await hit('/realtors/realtor-1/consult-requests', w.homeowner, w.env, {
    method: 'POST',
    body: JSON.stringify({ interest: 'buy', note: 'Pre-approval ready' }),
  }, '10.0.8.1')
  assert.equal(res.status, 201)
  const { id } = (await res.json()) as any
  const row = w.sqlite.prepare('SELECT * FROM realtor_consult_requests WHERE id = ?').get(id) as any
  assert.equal(row.interest, 'buy')
  assert.equal(row.listing_id, null)
  // And an empty body is still rejected, as before.
  const empty = await hit('/realtors/realtor-1/consult-requests', w.homeowner2, w.env, {
    method: 'POST',
    body: JSON.stringify({}),
  }, '10.0.8.2')
  assert.equal(empty.status, 400)
})
