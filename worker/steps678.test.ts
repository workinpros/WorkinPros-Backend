// Steps 6-8 (Claude-review plan) — server behavior tests.
// Step 6 (CC-03/CC-05/CC-14): message notifications run off the request
// path via waitUntil; a notification failure can no longer fail a stored
// message; push follows the push channel, not the in-app toggle.
// Step 7 (CC-08): proposals notify, resolve the pair's active booking,
// supersede the sender's older pending proposal, accept requires a
// booking truthfully, and GET returns the newest page.
// Step 8 (CC-07): findOrCreateConversation — a booking drives the
// thread's project context (NULL for a Quick Job).

import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { messagesRouter } from './routes/messages'
import { channelsFor } from './services/notify'
import { findOrCreateConversation } from './db/queries'

type SQLInputValue = string | number | null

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
      return statements.map((st) => {
        const res = sqlite.prepare(st.sql).run(...st.args)
        return { meta: { changes: Number(res.changes ?? 0) } }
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
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
  expires_at TEXT, created_at TEXT, user_agent TEXT
);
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
CREATE TABLE appointment_proposals (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, booking_id TEXT,
  proposed_by TEXT NOT NULL, proposed_to TEXT NOT NULL,
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  responded_at TEXT, client_id TEXT
);
CREATE TABLE bookings (
  id TEXT PRIMARY KEY, source_type TEXT, source_id TEXT, project_id TEXT,
  quick_job_id TEXT, homeowner_id TEXT NOT NULL, pro_id TEXT NOT NULL,
  amount_cents INTEGER, scheduled_at TEXT, status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, category TEXT, status TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT,
  read_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE notification_preferences (user_id TEXT PRIMARY KEY, matrix TEXT, updated_at TEXT);
CREATE TABLE push_devices (user_id TEXT, token TEXT);
`

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  return { sqlite, db: d1(sqlite) as unknown as D1Database }
}

function seedUser(sqlite: DatabaseSync, id: string, role: string) {
  sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)')
    .run(id, role, `${id}@example.com`, id)
  const token = `tok-${id}`
  const hash = createHash('sha256').update(token).digest('hex')
  sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)')
    .run(`sess-${id}`, id, hash, '2030-01-01T00:00:00.000Z')
  return token
}

// ── Expo fetch capture ────────────────────────────────────────────────
const expoCalls: any[] = []
const realFetch = globalThis.fetch
function stubFetch() {
  expoCalls.length = 0
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).includes('exp.host')) {
      const msgs = JSON.parse(init.body)
      expoCalls.push(msgs)
      return new Response(JSON.stringify({ data: msgs.map(() => ({ status: 'ok' })) }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
}
function unstubFetch() { globalThis.fetch = realFetch }

function makeApp(db: D1Database) {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  const captured: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => { captured.push(p) },
    passThroughOnException: () => {},
  }
  app.use('*', async (c, next) => {
    const auth = c.req.header('authorization') || ''
    const token = auth.replace(/^Bearer\s+/i, '')
    if (token) {
      const hash = createHash('sha256').update(token).digest('hex')
      const row = await db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?')
        .bind(hash).first<{ user_id: string }>()
      if (row) {
        const u = await db.prepare('SELECT role FROM users WHERE id = ?')
          .bind(row.user_id).first<{ role: string }>()
        c.set('userId', row.user_id)
        c.set('role', (u?.role ?? 'homeowner') as Vars['role'])
      }
    }
    await next()
  })
  app.route('/api', messagesRouter)
  const env = { DB: db } as unknown as Env
  return { app, env, ctx, captured }
}

async function call(app: any, env: Env, ctx: any, method: string, path: string, token: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://t${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx)
  return res
}

const future = (h: number) => new Date(Date.now() + h * 3600_000).toISOString()

// ── Step 6a: channel gating (pure) ────────────────────────────────────
test('channelsFor: push honors the matrix switch (Round 1) + the mobile channel (Round 2)', () => {
  const dflt = channelsFor({}, 'message_received')
  assert.equal(dflt.in_app, true)
  assert.equal(dflt.browser, true)

  // Round 2: the legacy desktop toggle no longer gates phone push;
  // the dedicated mobile channel key does.
  const noDesktop = channelsFor({ _settings: { toggles: { t_desktop_notifications: false } } }, 'message_received')
  assert.equal(noDesktop.browser, true)
  assert.equal(noDesktop.in_app, true)
  const noMobile = channelsFor({ _channels: { push: false } }, 'message_received')
  assert.equal(noMobile.browser, false)

  const noInApp = channelsFor({ message_received: { in_app: false } }, 'message_received')
  assert.equal(noInApp.in_app, false)
  assert.equal(noInApp.browser, false) // Round 1: the switch is labeled "In-app + push" in the app

  // Appointment types share the message family gates.
  const appt = channelsFor({ _channels: { push: false } }, 'appointment_proposed')
  assert.equal(appt.browser, false)
  assert.equal(appt.in_app, true)
})

// ── Step 6b: send path — waitUntil, decoupling, failure survival ─────
test('message send: notification via waitUntil; matrix switch stops row + push; send survives notify failure', async () => {
  const { sqlite, db } = openDb()
  const tokA = seedUser(sqlite, 'user-a', 'homeowner')
  seedUser(sqlite, 'user-b', 'pro')
  sqlite.prepare('INSERT INTO conversations (id, participant_a, participant_b) VALUES (?, ?, ?)')
    .run('conv-1', 'user-a', 'user-b')
  sqlite.prepare('INSERT INTO push_devices (user_id, token) VALUES (?, ?)')
    .run('user-b', 'ExponentPushToken[test]')

  stubFetch()
  try {
    const { app, env, ctx, captured } = makeApp(db)
    const countNotes = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?')
      .get('user-b') as { n: number }).n

    // 1) Normal send: 201, background notification row + exactly one push.
    let res = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'hello' })
    assert.equal(res.status, 201)
    await Promise.all(captured.splice(0))
    assert.equal(countNotes(), 1)
    assert.equal(expoCalls.length, 1)
    assert.equal(expoCalls[0][0].channelId, 'messages')
    assert.equal(expoCalls[0][0].data.type, 'message_received')

    // 2) Matrix switch OFF for the recipient: no new row AND no push
    // (Round 1 — the app labels this switch "In-app + push", so both
    // stop; this supersedes the Step 6 reading noted in the header).
    sqlite.prepare('INSERT INTO notification_preferences (user_id, matrix) VALUES (?, ?)')
      .run('user-b', JSON.stringify({ message_received: { in_app: false } }))
    res = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'again' })
    assert.equal(res.status, 201)
    await Promise.all(captured.splice(0))
    assert.equal(countNotes(), 1)
    assert.equal(expoCalls.length, 1)

    // 3) Push OFF (mobile channel key, Round 2), in-app back on:
    // row appears, no push.
    sqlite.prepare('UPDATE notification_preferences SET matrix = ? WHERE user_id = ?')
      .run(JSON.stringify({ _channels: { push: false } }), 'user-b')
    res = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'third' })
    assert.equal(res.status, 201)
    await Promise.all(captured.splice(0))
    // Build 73 grouping: the still-unread row from (1) absorbs this
    // message (timestamp bump) instead of stacking an identical row.
    assert.equal(countNotes(), 1)
    assert.equal(expoCalls.length, 1)
    // Once that row is read, the next message starts a fresh row.
    sqlite.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ?')
      .run(new Date().toISOString(), 'user-b')
    res = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'fourth message' })
    assert.equal(res.status, 201)
    await Promise.all(captured.splice(0))
    assert.equal(countNotes(), 2)
    assert.equal(expoCalls.length, 1)

    // 4) Notification pipeline broken (table gone): the send STILL
    // succeeds and the message is stored (CC-05).
    sqlite.exec('ALTER TABLE notifications RENAME TO notifications_gone')
    res = await call(app, env, ctx, 'POST', '/api/conversations/conv-1/messages', tokA, { body: 'fourth' })
    assert.equal(res.status, 201)
    await Promise.all(captured.splice(0))
    const msgs = sqlite.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?')
      .get('conv-1') as { n: number }
    assert.equal(msgs.n, 5)
    sqlite.exec('ALTER TABLE notifications_gone RENAME TO notifications')
  } finally {
    unstubFetch()
  }
})

// ── Step 7: proposals ─────────────────────────────────────────────────
test('proposals: notify, supersede, booking resolution, truthful accept gate, newest page', async () => {
  const { sqlite, db } = openDb()
  const tokA = seedUser(sqlite, 'user-a', 'homeowner')
  const tokB = seedUser(sqlite, 'user-b', 'pro')
  sqlite.prepare('INSERT INTO conversations (id, participant_a, participant_b) VALUES (?, ?, ?)')
    .run('conv-2', 'user-a', 'user-b')
  const { app, env, ctx, captured } = makeApp(db)
  const notesFor = (uid: string, type: string) => (sqlite.prepare(
    'SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = ?').get(uid, type) as { n: number }).n
  const propose = (token: string, h1: number, h2: number) =>
    call(app, env, ctx, 'POST', '/api/conversations/conv-2/appointment-proposals', token, { starts_at: future(h1), ends_at: future(h2) })

  // Pre-booking proposal: created, notifies the other party.
  let res = await propose(tokB, 2, 3)
  assert.equal(res.status, 201)
  const p1 = (await res.json()) as { proposal_id: string }
  await Promise.all(captured.splice(0))
  assert.equal(notesFor('user-a', 'appointment_proposed'), 1)
  let row = sqlite.prepare('SELECT booking_id, status FROM appointment_proposals WHERE id = ?')
    .get(p1.proposal_id) as { booking_id: string | null; status: string }
  assert.equal(row.booking_id, null)

  // Accepting it is refused with the truthful reason (not "finished").
  res = await call(app, env, ctx, 'POST', `/api/conversations/conv-2/appointment-proposals/${p1.proposal_id}/accept`, tokA)
  assert.equal(res.status, 409)
  const errBody = (await res.json()) as { error: string }
  assert.match(errBody.error, /confirmed booking is required/i)

  // A second proposal from the same sender supersedes the first.
  res = await propose(tokB, 4, 5)
  assert.equal(res.status, 201)
  const p2 = (await res.json()) as { proposal_id: string }
  await Promise.all(captured.splice(0))
  const row1 = sqlite.prepare('SELECT status FROM appointment_proposals WHERE id = ?')
    .get(p1.proposal_id) as { status: string }
  assert.equal(row1.status, 'superseded')
  const pendings = sqlite.prepare(
    "SELECT COUNT(*) AS n FROM appointment_proposals WHERE conversation_id = 'conv-2' AND status = 'pending'")
    .get() as { n: number }
  assert.equal(pendings.n, 1)

  // An active booking appears for the pair (context not yet attached):
  // the next proposal resolves it and becomes acceptable.
  sqlite.prepare(`INSERT INTO bookings (id, source_type, source_id, project_id, homeowner_id, pro_id, status)
                  VALUES ('bk-1', 'quote', 'q-1', 'proj-1', 'user-a', 'user-b', 'confirmed')`).run()
  res = await propose(tokB, 6, 7)
  assert.equal(res.status, 201)
  const p3 = (await res.json()) as { proposal_id: string }
  await Promise.all(captured.splice(0))
  row = sqlite.prepare('SELECT booking_id, status FROM appointment_proposals WHERE id = ?')
    .get(p3.proposal_id) as { booking_id: string | null; status: string }
  assert.equal(row.booking_id, 'bk-1')

  res = await call(app, env, ctx, 'POST', `/api/conversations/conv-2/appointment-proposals/${p3.proposal_id}/accept`, tokA)
  assert.equal(res.status, 200)
  await Promise.all(captured.splice(0))
  assert.equal(notesFor('user-b', 'appointment_accepted'), 1)

  // Stale stored context: the conversation points at a COMPLETED booking
  // while bk-1 is still active — a new proposal must resolve bk-1, not 409.
  sqlite.prepare(`INSERT INTO bookings (id, source_type, source_id, project_id, homeowner_id, pro_id, status)
                  VALUES ('bk-old', 'quote', 'q-0', 'proj-1', 'user-a', 'user-b', 'completed')`).run()
  sqlite.prepare("UPDATE conversations SET booking_id = 'bk-old' WHERE id = 'conv-2'").run()
  res = await propose(tokB, 12, 13)
  assert.equal(res.status, 201)
  const p5 = (await res.json()) as { proposal_id: string }
  await Promise.all(captured.splice(0))
  const row5 = sqlite.prepare('SELECT booking_id FROM appointment_proposals WHERE id = ?')
    .get(p5.proposal_id) as { booking_id: string | null }
  assert.equal(row5.booking_id, 'bk-1')
  sqlite.prepare("UPDATE conversations SET booking_id = NULL WHERE id = 'conv-2'").run()

  // Counter: new proposal, other side counters, proposer is notified.
  res = await propose(tokB, 8, 9)
  const p4 = (await res.json()) as { proposal_id: string }
  await Promise.all(captured.splice(0))
  res = await call(app, env, ctx, 'POST', `/api/conversations/conv-2/appointment-proposals/${p4.proposal_id}/counter`, tokA, { starts_at: future(10), ends_at: future(11) })
  assert.equal(res.status, 201)
  await Promise.all(captured.splice(0))
  assert.equal(notesFor('user-b', 'appointment_countered'), 1)

  // Newest page: 105 seeded proposals -> GET returns the newest 100,
  // ascending within the page.
  sqlite.prepare('INSERT INTO conversations (id, participant_a, participant_b) VALUES (?, ?, ?)')
    .run('conv-3', 'user-a', 'user-b')
  for (let i = 1; i <= 105; i++) {
    const ts = `2026-02-01T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`
    const day = String(1 + Math.floor(i / 60)).padStart(2, '0')
    sqlite.prepare(`INSERT INTO appointment_proposals (id, conversation_id, proposed_by, proposed_to, starts_at, ends_at, created_at)
                    VALUES (?, 'conv-3', 'user-b', 'user-a', ?, ?, ?)`)
      .run(`seed-${i}`, future(24), future(25), `2026-02-${day}T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`)
    void ts
  }
  res = await call(app, env, ctx, 'GET', '/api/conversations/conv-3/appointment-proposals', tokA)
  assert.equal(res.status, 200)
  const page = (await res.json()) as { proposals: { id: string }[] }
  assert.equal(page.proposals.length, 100)
  assert.equal(page.proposals[0].id, 'seed-6')   // oldest of the NEWEST page
  assert.equal(page.proposals[99].id, 'seed-105') // newest overall, last in page
})

// ── Step 8: conversation context follows the booking ─────────────────
test('findOrCreateConversation: booking drives project context (CC-07)', async () => {
  const { sqlite, db } = openDb()
  seedUser(sqlite, 'user-a', 'homeowner')
  seedUser(sqlite, 'user-b', 'pro')
  sqlite.prepare("INSERT INTO projects (id, owner_id, title, status) VALUES ('proj-old', 'user-a', 'Roof', 'completed')").run()
  sqlite.prepare("INSERT INTO projects (id, owner_id, title, status) VALUES ('proj-new', 'user-a', 'Deck', 'open')").run()
  // Quick Job booking: project_id NULL. Quote booking: project proj-new.
  sqlite.prepare(`INSERT INTO bookings (id, source_type, quick_job_id, homeowner_id, pro_id, status)
                  VALUES ('bk-qj', 'quick_job', 'qj-1', 'user-a', 'user-b', 'confirmed')`).run()
  sqlite.prepare(`INSERT INTO bookings (id, source_type, source_id, project_id, homeowner_id, pro_id, status)
                  VALUES ('bk-q', 'quote', 'q-1', 'proj-new', 'user-a', 'user-b', 'confirmed')`).run()

  const convId = await findOrCreateConversation(db, 'user-a', 'user-b', 'proj-old', null)
  const get = () => ({ ...(sqlite.prepare('SELECT project_id, booking_id FROM conversations WHERE id = ?')
    .get(convId) as { project_id: string | null; booking_id: string | null }) })
  assert.deepEqual(get(), { project_id: 'proj-old', booking_id: null })

  // The repeat customer wins a Quick Job: the finished project must NOT
  // stay attached to the thread.
  await findOrCreateConversation(db, 'user-a', 'user-b', null, 'bk-qj')
  assert.deepEqual(get(), { project_id: null, booking_id: 'bk-qj' })

  // A quote booking attaches its own project.
  await findOrCreateConversation(db, 'user-a', 'user-b', 'proj-new', 'bk-q')
  assert.deepEqual(get(), { project_id: 'proj-new', booking_id: 'bk-q' })

  // Unknown booking id: context is not wiped (old COALESCE behavior).
  await findOrCreateConversation(db, 'user-a', 'user-b', null, 'bk-missing')
  assert.deepEqual(get(), { project_id: 'proj-new', booking_id: 'bk-q' })
})
