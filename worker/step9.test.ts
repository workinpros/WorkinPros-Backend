// Step 9 (Q4) verification: idempotent sends.
// - A retried message POST with the same client_id returns the original
//   row: no duplicate message, no duplicate notification.
// - Two identical texts with different client_ids are two messages
//   (the old mutationKey coalescing collapse is gone server-side too).
// - Sends without a client_id behave exactly as before.
// - A retried photo POST is deduped BEFORE any file store is attempted.
// - Proposal create/counter dedupe on client_id the same way.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { messagesRouter } from './routes/messages'
import { insertMessage } from './db/queries'

type SQLInputValue = string | number | null | Uint8Array

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            sql, args,
            async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
            async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
            async all() { return { results: sqlite.prepare(sql).all(...args) } },
          }
        },
      }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      return stmts.map((st) => {
        const r = sqlite.prepare(st.sql).run(...st.args)
        return { meta: { changes: Number(r.changes ?? 0) } }
      })
    },
  }
}

const SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL, full_name TEXT,
  phone TEXT, address TEXT, avatar_key TEXT, status TEXT NOT NULL DEFAULT 'active',
  pro_signup_payment_required INTEGER DEFAULT 0, deleted_at TEXT, updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at TEXT, created_at TEXT, user_agent TEXT);
CREATE TABLE blocked_users (blocker_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (blocker_id, blocked_id));
CREATE TABLE conversations (
  id TEXT PRIMARY KEY, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL,
  project_id TEXT, booking_id TEXT, last_message_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sender_id TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '', attachment_key TEXT, attachment_mime TEXT,
  attachment_name TEXT, read_at TEXT, client_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX uq_messages_client_id ON messages(conversation_id, sender_id, client_id) WHERE client_id IS NOT NULL;
CREATE TABLE appointment_proposals (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, booking_id TEXT,
  proposed_by TEXT NOT NULL, proposed_to TEXT NOT NULL,
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  responded_at TEXT, client_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX uq_proposals_client_id ON appointment_proposals(conversation_id, proposed_by, client_id) WHERE client_id IS NOT NULL;
CREATE TABLE bookings (
  id TEXT PRIMARY KEY, source_type TEXT NOT NULL, source_id TEXT NOT NULL,
  project_id TEXT, quick_job_id TEXT, homeowner_id TEXT NOT NULL, pro_id TEXT NOT NULL,
  amount_cents INTEGER, status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL DEFAULT 'open', homeowner_id TEXT, budget_cents INTEGER);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT,
  read_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE notification_preferences (user_id TEXT PRIMARY KEY, matrix TEXT, updated_at TEXT);
CREATE TABLE push_devices (user_id TEXT, token TEXT);
CREATE TABLE media (id TEXT PRIMARY KEY, key TEXT UNIQUE, owner_id TEXT, mime TEXT, size INTEGER, purpose TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z');
`

function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  const db = d1(sqlite) as unknown as D1Database
  for (const [id, role] of [['user-a', 'homeowner'], ['user-b', 'pro']] as const) {
    sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)').run(id, role, `${id}@x.com`, id)
    const hash = createHash('sha256').update(`tok-${id}`).digest('hex')
    sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)').run(`s-${id}`, id, hash, '2030-01-01T00:00:00.000Z')
  }
  sqlite.prepare('INSERT INTO conversations (id, participant_a, participant_b) VALUES (?, ?, ?)').run('conv-1', 'user-a', 'user-b')
  sqlite.prepare('INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status) VALUES (?, ?, ?, ?, ?, ?)').run('bk-1', 'quote', 'q-1', 'user-a', 'user-b', 'confirmed')

  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.use('*', async (c, next) => {
    const token = (c.req.header('authorization') || '').replace(/^Bearer\s+/i, '')
    const hash = createHash('sha256').update(token).digest('hex')
    const row = await db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').bind(hash).first<{ user_id: string }>()
    if (row) {
      const u = await db.prepare('SELECT role FROM users WHERE id = ?').bind(row.user_id).first<{ role: string }>()
      c.set('userId', row.user_id)
      c.set('role', (u?.role ?? 'homeowner') as Vars['role'])
    }
    await next()
  })
  app.route('/api', messagesRouter)
  const env = { DB: db } as unknown as Env
  const captured: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => { captured.push(p) }, passThroughOnException: () => {} } as unknown as ExecutionContext
  return { sqlite, app, env, ctx, captured }
}

async function call(app: any, env: Env, ctx: any, method: string, path: string, token: string, body?: unknown) {
  const init: RequestInit = { method, headers: { authorization: `Bearer ${token}` } }
  if (body !== undefined) {
    ;(init.headers as any)['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return app.fetch(new Request(`http://t${path}`, init), env, ctx)
}

const future = (h: number) => new Date(Date.now() + h * 3600_000).toISOString()

test('messages: same client_id twice = one message, one notification; response carries the row', async () => {
  const { sqlite, app, env, ctx, captured } = setup()
  const tokA = 'tok-user-a'

  const r1 = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'hello', client_id: 'cid-1' })
  assert.equal(r1.status, 201)
  const j1 = (await r1.json()) as any
  assert.equal(j1.message.client_id, 'cid-1')
  assert.equal(j1.message.body, 'hello')
  await Promise.all(captured.splice(0))

  const r2 = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'hello', client_id: 'cid-1' })
  assert.equal(r2.status, 200)
  const j2 = (await r2.json()) as any
  assert.equal(j2.deduped, true)
  assert.equal(j2.id, j1.id)
  await Promise.all(captured.splice(0))

  const msgs = sqlite.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get('conv-1') as { n: number }
  assert.equal(msgs.n, 1)
  const notes = sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 'user-b' AND type = 'message_received'").get() as { n: number }
  assert.equal(notes.n, 1)

  // Two quick identical texts, different client_ids: two messages.
  await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'ok', client_id: 'cid-2' })
  await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'ok', client_id: 'cid-3' })
  // No client_id at all: unchanged legacy behavior (each POST is a send).
  await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'legacy' })
  await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'legacy' })
  const total = sqlite.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get('conv-1') as { n: number }
  assert.equal(total.n, 5)
  await Promise.all(captured.splice(0))
})

test('messages: a retried photo POST dedupes before any store attempt', async () => {
  const { sqlite, app, env, ctx, captured } = setup()
  // A photo send that already landed (row + stored key + media record).
  sqlite.prepare(
    `INSERT INTO messages (id, conversation_id, sender_id, body, attachment_key, attachment_mime, client_id)
     VALUES ('m-photo', 'conv-1', 'user-a', '', 'chat/proof.jpg', 'image/jpeg', 'cid-photo')`,
  ).run()
  sqlite.prepare("INSERT INTO media (id, key, owner_id, mime, size, purpose) VALUES ('med-1', 'chat/proof.jpg', 'user-a', 'image/jpeg', 10, 'chat')").run()

  const fd = new FormData()
  fd.append('client_id', 'cid-photo')
  fd.append('file', new File([new Uint8Array([1, 2, 3])], 'proof.jpg', { type: 'image/jpeg' }))
  // The env has NO media binding: if the handler tried to store the file
  // it could not return this row. A 200 deduped response proves the
  // lookup ran first.
  const res = await app.fetch(new Request('http://t/api/conversations/conv-1/messages', {
    method: 'POST', headers: { authorization: 'Bearer tok-user-a' }, body: fd,
  }), env, ctx)
  assert.equal(res.status, 200)
  const j = (await res.json()) as any
  assert.equal(j.deduped, true)
  assert.equal(j.id, 'm-photo')
  const msgs = sqlite.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get('conv-1') as { n: number }
  assert.equal(msgs.n, 1)
  const media = sqlite.prepare('SELECT COUNT(*) AS n FROM media').get() as { n: number }
  assert.equal(media.n, 1)
  await Promise.all(captured.splice(0))
})

test('proposals: create and counter dedupe on client_id', async () => {
  const { sqlite, app, env, ctx, captured } = setup()
  const tokA = 'tok-user-a'
  const tokB = 'tok-user-b'

  const p1 = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/appointment-proposals', tokB,
    { starts_at: future(30), ends_at: future(31), client_id: 'pcid-1' })
  assert.equal(p1.status, 201)
  const pj1 = (await p1.json()) as any
  await Promise.all(captured.splice(0))

  const p2 = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/appointment-proposals', tokB,
    { starts_at: future(30), ends_at: future(31), client_id: 'pcid-1' })
  assert.equal(p2.status, 200)
  const pj2 = (await p2.json()) as any
  assert.equal(pj2.deduped, true)
  assert.equal(pj2.proposal_id, pj1.proposal_id)
  await Promise.all(captured.splice(0))

  let rows = sqlite.prepare('SELECT COUNT(*) AS n FROM appointment_proposals WHERE conversation_id = ?').get('conv-1') as { n: number }
  assert.equal(rows.n, 1)
  let notes = sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE type = 'appointment_proposed'").get() as { n: number }
  assert.equal(notes.n, 1)

  // Counter with a client_id, sent twice: one counter-proposal, one notify.
  const c1 = await call(app, env, ctx, 'POST', `/api/conversations/conv-1/appointment-proposals/${pj1.proposal_id}/counter`, tokA,
    { starts_at: future(32), ends_at: future(33), client_id: 'ccid-1' })
  assert.equal(c1.status, 201)
  const cj1 = (await c1.json()) as any
  await Promise.all(captured.splice(0))
  const c2 = await call(app, env, ctx, 'POST', `/api/conversations/conv-1/appointment-proposals/${pj1.proposal_id}/counter`, tokA,
    { starts_at: future(32), ends_at: future(33), client_id: 'ccid-1' })
  // The retried counter hits the dedupe BEFORE the original-status check
  // would 409 it (the original is superseded by the first counter).
  assert.equal(c2.status, 200)
  const cj2 = (await c2.json()) as any
  assert.equal(cj2.deduped, true)
  assert.equal(cj2.proposal_id, cj1.proposal_id)
  await Promise.all(captured.splice(0))

  rows = sqlite.prepare('SELECT COUNT(*) AS n FROM appointment_proposals WHERE conversation_id = ?').get('conv-1') as { n: number }
  assert.equal(rows.n, 2)
  notes = sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE type = 'appointment_countered'").get() as { n: number }
  assert.equal(notes.n, 1)
})

test('the unique index itself stops a racing duplicate insert', async () => {
  const { sqlite } = setup()
  const db = d1(sqlite) as unknown as D1Database
  await insertMessage(db, { conversation_id: 'conv-1', sender_id: 'user-a', body: 'race', client_id: 'cid-race' })
  await assert.rejects(
    insertMessage(db, { conversation_id: 'conv-1', sender_id: 'user-a', body: 'race', client_id: 'cid-race' }),
  )
  // Same client_id from the OTHER sender is a different send.
  await insertMessage(db, { conversation_id: 'conv-1', sender_id: 'user-b', body: 'race', client_id: 'cid-race' })
  const rows = sqlite.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id = 'cid-race'").get() as { n: number }
  assert.equal(rows.n, 2)
})
