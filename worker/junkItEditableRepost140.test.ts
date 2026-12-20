import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-ignore node:sqlite is a Node 22.5+ builtin without bundled types here.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
// @ts-ignore importing the worker entry with its .ts extension (tsx resolves it)
import worker from './index.ts'

// #140: editable repost. POST /junk-it/:id/repost with no body stays the
// exact copy it always was; with create-field overrides the fresh job
// carries the edited values (validated like a new post); a job the plain
// repost gate refuses is refused with edits too.
const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, password_hash TEXT, password_salt TEXT, full_name TEXT, status TEXT DEFAULT 'active', email_verified_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT, deleted_at TEXT, address TEXT);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE junk_it_requests (id TEXT PRIMARY KEY, owner_id TEXT, pro_id TEXT, status TEXT DEFAULT 'active', description TEXT, photo_keys TEXT DEFAULT '[]', address TEXT, lat REAL, lng REAL, access TEXT, stairs INTEGER DEFAULT 0, heavy INTEGER DEFAULT 0, quantity TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', expires_at TEXT, accepted_at TEXT, completed_at TEXT, cancelled_at TEXT, pickup_zip TEXT, urgency TEXT, chosen_bid_id TEXT, agreed_price_cents INTEGER, reposted_to_id TEXT);
CREATE TABLE media (id TEXT PRIMARY KEY, key TEXT, owner_id TEXT, mime TEXT, purpose TEXT);
CREATE TABLE notification_preferences (user_id TEXT PRIMARY KEY, matrix TEXT, updated_at TEXT);
CREATE TABLE notifications (id TEXT PRIMARY KEY, user_id TEXT, type TEXT, payload TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE analytics_events (id TEXT PRIMARY KEY, event TEXT, path TEXT, role TEXT, plan TEXT, category TEXT, props_json TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE junk_it_bids (id TEXT PRIMARY KEY, junk_it_id TEXT, pro_id TEXT, status TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE junk_it_interests (id TEXT PRIMARY KEY, junk_it_id TEXT, pro_id TEXT, created_at TEXT);
-- #140b: the cancel door's batch also settles the job's booking + pending offers.
CREATE TABLE bookings (id TEXT PRIMARY KEY, junk_it_id TEXT, status TEXT, cancel_reason TEXT, pro_marked_done_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE junk_it_offers (id TEXT PRIMARY KEY, junk_it_id TEXT, conversation_id TEXT, from_user_id TEXT, amount_cents INTEGER, kind TEXT, status TEXT, created_at TEXT, updated_at TEXT);`)
function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          const stmt = sqlite.prepare(sql)
          return {
            // batch() replays statements from their sql+args, so carry both.
            sql, args,
            async run() { const r = stmt.run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null },
            async all() { return { results: stmt.all(...args) } },
          }
        },
      }
    },
    async batch(stmts: { sql: string; args: any[] }[]) {
      return stmts.map((st) => { const r = sqlite.prepare(st.sql).run(...st.args); return { meta: { changes: Number(r.changes ?? 0) } } })
    },
  } as any
}
const hash = (t: string) => createHash('sha256').update(t).digest('hex')
function user(id: string, role: string, tok: string) {
  db.prepare('INSERT INTO users (id, role, email, full_name, email_verified_at) VALUES (?, ?, ?, ?, ?)').run(id, role, id + '@example.com', id, '2026-01-01T00:00:00.000Z')
  db.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run('s-' + id, id, hash(tok), '2099-01-01T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
  return tok
}
function media(key: string, ownerId: string) {
  db.prepare("INSERT INTO media (id, key, owner_id, mime, purpose) VALUES (?, ?, ?, 'image/jpeg', 'junk_it')").run('m-' + key, key, ownerId)
}
function job(id: string, status: string, expiresAt: string) {
  db.prepare(`INSERT INTO junk_it_requests
    (id, owner_id, status, description, photo_keys, address, lat, lng, access, stairs, heavy, quantity, pickup_zip, urgency, expires_at)
    VALUES (?, 'owner-140', ?, 'Old couch and boxes', '["junk_it/owner1.jpg"]', '12 Main St, Providence, RI 02903', 41.82, -71.41, '["garage"]', 1, 1, 'One couch', '02903', 'flexible', ?)`)
    .run(id, status, expiresAt)
}
const env = { DB: d1(db), WORKER_ENV: 'local' } as any // local skips the canonical-host 301
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const call = (method: string, path: string, tok?: string, body?: unknown) =>
  worker.fetch(new Request('http://t' + path, {
    method,
    headers: { ...(tok ? { authorization: 'Bearer ' + tok } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }), env, ctx)

// Geocode is the only network the repost path can touch (when the ZIP or
// address changed). Pin it to a fixed point so the tests are hermetic.
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any) => {
  const url = String(input?.url ?? input)
  if (url.includes('nominatim')) {
    return new Response(JSON.stringify([{ lat: '41.5', lon: '-71.3' }]), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return realFetch(input)
}) as any

const owner = user('owner-140', 'homeowner', 'tok-owner-140')
user('other-140', 'homeowner', 'tok-other-140')
media('junk_it/owner1.jpg', 'owner-140')
media('junk_it/owner2.jpg', 'owner-140')
media('junk_it/other1.jpg', 'other-140')
job('job-expired', 'expired', '2026-12-01T00:00:00.000Z')
job('job-cancelled', 'cancelled', '2027-01-01T00:00:00.000Z')
job('job-active', 'active', '2099-01-01T00:00:00.000Z')
job('job-edit', 'expired', '2026-12-01T00:00:00.000Z')
job('job-zip', 'expired', '2026-12-01T00:00:00.000Z')
job('job-badphoto', 'expired', '2026-12-01T00:00:00.000Z')

const row = (id: string) => db.prepare('SELECT * FROM junk_it_requests WHERE id = ?').get(id) as any

test('#140: unedited repost is still the exact copy', async () => {
  const res = await call('POST', '/api/junk-it/job-expired/repost', owner, {})
  assert.equal(res.status, 201)
  const body = await res.json() as any
  const fresh = body.junk_it
  assert.ok(fresh?.id && fresh.id !== 'job-expired')
  const stored = row(fresh.id)
  assert.equal(stored.description, 'Old couch and boxes')
  assert.equal(stored.photo_keys, '["junk_it/owner1.jpg"]')
  assert.equal(stored.address, '12 Main St, Providence, RI 02903')
  assert.equal(stored.lat, 41.82)
  assert.equal(stored.lng, -71.41)
  assert.equal(stored.access, '["garage"]')
  assert.equal(stored.stairs, 1)
  assert.equal(stored.heavy, 1)
  assert.equal(stored.quantity, 'One couch')
  assert.equal(stored.pickup_zip, '02903')
  assert.equal(stored.urgency, 'flexible')
  assert.equal(stored.status, 'active')
  assert.equal(row('job-expired').reposted_to_id, fresh.id)
})

test('#140 reversed (Dec 20, 2026): a cancelled job can never be reposted — Delete is permanent', async () => {
  const res = await call('POST', '/api/junk-it/job-cancelled/repost', owner, {})
  assert.equal(res.status, 409)
  const body = await res.json() as any
  assert.equal(body.code, 'not_expired')
})

test('#140: edited repost lands the changed values on the new job', async () => {
  const res = await call('POST', '/api/junk-it/job-edit/repost', owner, {
    description: 'Two couches and a fridge',
    photo_keys: ['junk_it/owner2.jpg', 'junk_it/owner1.jpg'],
    access: ['curbside'],
    stairs: 0,
    heavy: false,
    quantity: 'Two couches',
    urgency: 'asap',
  })
  assert.equal(res.status, 201)
  const body = await res.json() as any
  const stored = row(body.junk_it.id)
  assert.equal(stored.description, 'Two couches and a fridge')
  assert.equal(stored.photo_keys, '["junk_it/owner2.jpg","junk_it/owner1.jpg"]')
  assert.equal(stored.access, '["curbside"]')
  assert.equal(stored.stairs, 0)
  assert.equal(stored.heavy, 0)
  assert.equal(stored.quantity, 'Two couches')
  assert.equal(stored.urgency, 'asap')
  // Location untouched: the original point rides along, no re-geocode.
  assert.equal(stored.lat, 41.82)
  assert.equal(stored.lng, -71.41)
  assert.equal(stored.pickup_zip, '02903')
  assert.equal(row('job-edit').reposted_to_id, body.junk_it.id)
})

test('#140: editing the ZIP re-verifies the location', async () => {
  const res = await call('POST', '/api/junk-it/job-zip/repost', owner, { pickup_zip: '02860' })
  assert.equal(res.status, 201)
  const body = await res.json() as any
  const stored = row(body.junk_it.id)
  assert.equal(stored.pickup_zip, '02860')
  assert.equal(stored.lat, 41.5)
  assert.equal(stored.lng, -71.3)
})

test('#140: an edited repost cannot use someone elses photo', async () => {
  const res = await call('POST', '/api/junk-it/job-badphoto/repost', owner, {
    photo_keys: ['junk_it/other1.jpg'],
  })
  assert.equal(res.status, 400)
  // A refused edit must not burn the one repost the job gets.
  assert.equal(row('job-badphoto').reposted_to_id, null)
})

test('#140: an edited repost still needs at least one photo', async () => {
  const res = await call('POST', '/api/junk-it/job-badphoto/repost', owner, { photo_keys: [] })
  assert.equal(res.status, 400)
  assert.equal(row('job-badphoto').reposted_to_id, null)
})

test('#140: a job that cannot repost cannot be edit-reposted either', async () => {
  const res = await call('POST', '/api/junk-it/job-active/repost', owner, { description: 'Sneaky edit' })
  assert.equal(res.status, 409)
  const count = db.prepare("SELECT COUNT(*) AS n FROM junk_it_requests WHERE description = 'Sneaky edit'").get() as any
  assert.equal(count.n, 0)
  assert.equal(row('job-active').reposted_to_id, null)
})

test('#140: a second repost of the same job is refused, edited or not', async () => {
  const res = await call('POST', '/api/junk-it/job-expired/repost', owner, { description: 'Again' })
  assert.equal(res.status, 409)
  const body = await res.json() as any
  assert.equal(body.code, 'already_reposted')
})

test('#140b: deleting a job (the cancel door) is terminal — it cannot be reposted afterwards', async () => {
  const cxl = await call('POST', '/api/junk-it/job-active/cancel', owner, {})
  assert.equal(cxl.status, 200)
  assert.equal(row('job-active').status, 'cancelled')
  const res = await call('POST', '/api/junk-it/job-active/repost', owner, {})
  assert.equal(res.status, 409)
})
