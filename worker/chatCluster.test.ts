import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-ignore node:sqlite is a Node 22.5+ builtin without bundled types here.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
// @ts-ignore importing the worker entry with its .ts extension (tsx resolves it)
import worker from './index.ts'
import { getConversationPeerCard, listConversations } from './db/queries'
import { parseRangeHeader } from './services/storage'

// Chat cluster: #158 inbox paging, #180 peer-card verified meaning,
// #163 Range streaming on the file door, #165 counter-proposal race.
function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          const stmt = sqlite.prepare(sql)
          return {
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

const SCHEMA = `CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, password_hash TEXT, password_salt TEXT, full_name TEXT, phone TEXT, address TEXT, status TEXT DEFAULT 'active', email_verified_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT, deleted_at TEXT, avatar_key TEXT);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT, logo_key TEXT, verified_status TEXT DEFAULT 'none', verified_tier INTEGER DEFAULT 0);
CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, photo_key TEXT, brokerage TEXT, areas_served TEXT DEFAULT '[]', verified_status TEXT DEFAULT 'none', visibility_chosen_at TEXT);
CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, description TEXT, category TEXT, status TEXT, address TEXT, budget_min_cents INTEGER, budget_max_cents INTEGER, photo_keys TEXT DEFAULT '[]', lat REAL, lng REAL, timeline TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE quotes (id TEXT PRIMARY KEY, project_id TEXT, pro_id TEXT, status TEXT DEFAULT 'sent');
CREATE TABLE bookings (id TEXT PRIMARY KEY, homeowner_id TEXT, pro_id TEXT, status TEXT, project_id TEXT, quick_job_id TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, owner_id TEXT, category TEXT, address TEXT, description TEXT, status TEXT, budget_min_cents INTEGER, budget_max_cents INTEGER, photo_keys TEXT DEFAULT '[]', lat REAL, lng REAL, timeline TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE quick_job_bids (id TEXT PRIMARY KEY, quick_job_id TEXT, pro_id TEXT, status TEXT);
CREATE TABLE conversations (id TEXT PRIMARY KEY, participant_a TEXT, participant_b TEXT, project_id TEXT, booking_id TEXT, last_message_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, sender_id TEXT, body TEXT, attachment_key TEXT, attachment_mime TEXT, attachment_name TEXT, read_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE appointment_proposals (id TEXT PRIMARY KEY, conversation_id TEXT, booking_id TEXT, proposed_by TEXT, proposed_to TEXT, starts_at TEXT, ends_at TEXT, status TEXT DEFAULT 'pending', client_id TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', responded_at TEXT);
CREATE TABLE blocked_users (id TEXT PRIMARY KEY, blocker_id TEXT, blocked_id TEXT);
CREATE TABLE notifications (id TEXT PRIMARY KEY, user_id TEXT, kind TEXT, payload TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', read_at TEXT);
CREATE TABLE notification_preferences (user_id TEXT PRIMARY KEY, prefs TEXT);
CREATE TABLE media (key TEXT PRIMARY KEY, owner_id TEXT, mime TEXT, size INTEGER, purpose TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');`

function user(db: DatabaseSync, id: string, role: string) {
  db.prepare('INSERT INTO users (id, role, email, full_name, email_verified_at) VALUES (?, ?, ?, ?, ?)').run(id, role, id + '@example.com', 'Name ' + id, '2026-01-01T00:00:00.000Z')
}

// ── #158 ──
test('#158: the inbox pages past the first rows', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  user(db, 'me', 'homeowner')
  for (let i = 1; i <= 5; i++) {
    user(db, 'peer' + i, 'pro')
    db.prepare('INSERT INTO conversations (id, participant_a, participant_b, last_message_at) VALUES (?, ?, ?, ?)')
      .run('c' + i, 'me', 'peer' + i, '2026-12-0' + i + 'T00:00:00.000Z')
  }
  const wrap = d1(db)
  const page1 = await listConversations(wrap, 'me', { limit: 2, offset: 0 })
  const page2 = await listConversations(wrap, 'me', { limit: 2, offset: 2 })
  const page3 = await listConversations(wrap, 'me', { limit: 2, offset: 4 })
  assert.deepEqual(page1.map((r: any) => r.id), ['c5', 'c4'])
  assert.deepEqual(page2.map((r: any) => r.id), ['c3', 'c2'])
  assert.deepEqual(page3.map((r: any) => r.id), ['c1'])
  const dflt = await listConversations(wrap, 'me')
  assert.equal(dflt.length, 5)
})

// ── #180 ──
test('#180: the chat peer mark means profile-complete, not the stored status', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  user(db, 'me', 'homeowner')
  // Realtor A: stored status approved, but setup incomplete (no brokerage)
  user(db, 'realtor-a', 'realtor')
  db.prepare("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, verified_status) VALUES ('realtor-a', '', '[\"Providence, RI\"]', 'approved')").run()
  // Realtor B: setup complete, stored status never approved
  user(db, 'realtor-b', 'realtor')
  db.prepare("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, verified_status) VALUES ('realtor-b', 'Bay Realty', '[\"Providence, RI\"]', 'none')").run()
  // Pro: approved + complete basics vs approved but missing phone
  user(db, 'pro-a', 'pro')
  db.prepare("UPDATE users SET phone = '4015551234' WHERE id = 'pro-a'").run()
  db.prepare("INSERT INTO pro_profiles (user_id, business_name, verified_status, verified_tier) VALUES ('pro-a', 'Ace Plumbing', 'approved', 1)").run()
  user(db, 'pro-b', 'pro')
  db.prepare("INSERT INTO pro_profiles (user_id, business_name, verified_status, verified_tier) VALUES ('pro-b', 'Beta Builds', 'approved', 1)").run()
  const wrap = d1(db)
  const conv = { id: 'cx', participant_a: 'me', participant_b: 'x', project_id: null, booking_id: null }
  const cardA = await getConversationPeerCard(wrap, { ...conv, participant_b: 'realtor-a' }, 'me')
  assert.equal(cardA!.user.is_verified, false)
  const cardB = await getConversationPeerCard(wrap, { ...conv, participant_b: 'realtor-b' }, 'me')
  assert.equal(cardB!.user.is_verified, true)
  const cardPA = await getConversationPeerCard(wrap, { ...conv, participant_b: 'pro-a' }, 'me')
  assert.equal(cardPA!.user.is_verified, true)
  const cardPB = await getConversationPeerCard(wrap, { ...conv, participant_b: 'pro-b' }, 'me')
  assert.equal(cardPB!.user.is_verified, false)
})

// ── #163 ──
test('#163: range parsing follows the single-range rules', () => {
  assert.deepEqual(parseRangeHeader('bytes=2-5'), { offset: 2, length: 4 })
  assert.deepEqual(parseRangeHeader('bytes=7-'), { offset: 7 })
  assert.deepEqual(parseRangeHeader('bytes=-4'), { suffix: 4 })
  assert.equal(parseRangeHeader('bytes=9-3'), null)
  assert.equal(parseRangeHeader('items=0-1'), null)
  assert.equal(parseRangeHeader(null), null)
})

test('#163: the file door answers 206 with the requested slice', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  user(db, 'owner-f', 'homeowner')
  db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s-of', 'owner-f', ?, '2099-01-01T00:00:00.000Z', '2026-12-19T00:00:00.000Z')").run(hash('tok-owner-f'))
  db.prepare("INSERT INTO media (key, owner_id, mime, size, purpose) VALUES ('chat/vid1.mp4', 'owner-f', 'video/mp4', 10, 'chat')").run()
  const data = new TextEncoder().encode('0123456789')
  const MEDIA = {
    async get(key: string, opts?: any) {
      if (key !== 'chat/vid1.mp4') return null
      let body = data
      let range: any = undefined
      if (opts?.range) {
        const r = opts.range
        if (r.suffix != null) { body = data.slice(data.length - r.suffix); range = { suffix: r.suffix } }
        else { const end = r.length != null ? r.offset + r.length : data.length; body = data.slice(r.offset, end); range = { offset: r.offset, length: body.length } }
      }
      return {
        body: new Response(body).body, size: data.length, range,
        httpEtag: '"e1"', writeHttpMetadata(h: Headers) { h.set('content-type', 'video/mp4') },
      }
    },
  }
  const env = { DB: d1(db), WORKER_ENV: 'local', MEDIA } as any
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  const auth = { authorization: 'Bearer tok-owner-f' }
  const res = await worker.fetch(new Request('http://t/api/files/chat/vid1.mp4', { headers: { ...auth, range: 'bytes=2-5' } }), env, ctx)
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), 'bytes 2-5/10')
  assert.equal(await res.text(), '2345')
  const full = await worker.fetch(new Request('http://t/api/files/chat/vid1.mp4', { headers: auth }), env, ctx)
  assert.equal(full.status, 200)
  assert.equal(await full.text(), '0123456789')
})

// ── #165 ──
test('#165: a counter lands once; a repeat is refused without adding a row', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  user(db, 'pro-c', 'pro')
  user(db, 'home-c', 'homeowner')
  db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s-hc', 'home-c', ?, '2099-01-01T00:00:00.000Z', '2026-12-19T00:00:00.000Z')").run(hash('tok-home-c'))
  db.prepare("INSERT INTO conversations (id, participant_a, participant_b) VALUES ('conv-165', 'pro-c', 'home-c')").run()
  db.prepare("INSERT INTO appointment_proposals (id, conversation_id, proposed_by, proposed_to, starts_at, ends_at, status) VALUES ('prop-165', 'conv-165', 'pro-c', 'home-c', '2027-01-05T15:00:00.000Z', '2027-01-05T16:00:00.000Z', 'pending')").run()
  const env = { DB: d1(db), WORKER_ENV: 'local' } as any
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  const counter = () => worker.fetch(new Request('http://t/api/conversations/conv-165/appointment-proposals/prop-165/counter', {
    method: 'POST', headers: { authorization: 'Bearer tok-home-c', 'content-type': 'application/json' },
    body: JSON.stringify({ starts_at: '2027-01-06T15:00:00.000Z', ends_at: '2027-01-06T16:00:00.000Z' }),
  }), env, ctx)
  const first = await counter()
  assert.equal(first.status, 201)
  const second = await counter()
  assert.equal(second.status, 409)
  const rows = db.prepare("SELECT status, COUNT(*) AS n FROM appointment_proposals GROUP BY status ORDER BY status").all() as any[]
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.n]))
  assert.deepEqual(byStatus, { pending: 1, superseded: 1 })
})
