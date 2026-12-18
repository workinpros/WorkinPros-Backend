// Regression tests for the appointment-accept success check.
//
// Bug: the accept handler required meta.changes === 1 after its UPDATE,
// but the migration-0066 accept triggers write extra rows (the booking's
// scheduled_at, superseded sibling proposals, a superseded prior
// accept), and some D1 runtimes count trigger writes in meta.changes.
// Under such a runtime a LANDED accept reported 2+ changes and the
// handler wrongly answered 409 "Proposal is no longer available".
// (Found live on the local wrangler/miniflare stack, Nov 18 2026.)
//
// These tests run the real routes against the real production triggers,
// once with plain sqlite change counting and once with a wrapper that
// emulates a trigger-counting runtime. The accept must succeed — and
// its side effects must land — under BOTH.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { messagesRouter } from './routes/messages'

type SQLInputValue = string | number | null | Uint8Array

const ACCEPT_SQL = /UPDATE appointment_proposals[\s\S]*status = 'accepted'/

function d1(sqlite: DatabaseSync, countTriggerWrites: boolean) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            sql, args,
            async run() {
              // Emulate a trigger-counting runtime for the accept
              // statement: count, ahead of the update, every row the
              // migration-0066 triggers are about to write.
              let extra = 0
              if (countTriggerWrites && ACCEPT_SQL.test(sql)) {
                const target = sqlite.prepare(
                  'SELECT booking_id FROM appointment_proposals WHERE id = ? AND status = \'pending\'',
                ).get(args[0] as string) as { booking_id: string | null } | undefined
                if (target?.booking_id) {
                  const booking = sqlite.prepare('SELECT COUNT(*) AS n FROM bookings WHERE id = ?')
                    .get(target.booking_id) as { n: number }
                  const siblings = sqlite.prepare(
                    "SELECT COUNT(*) AS n FROM appointment_proposals WHERE booking_id = ? AND id != ? AND status = 'pending'",
                  ).get(target.booking_id, args[0] as string) as { n: number }
                  const priorAccepted = sqlite.prepare(
                    "SELECT COUNT(*) AS n FROM appointment_proposals WHERE booking_id = ? AND status = 'accepted'",
                  ).get(target.booking_id) as { n: number }
                  extra = booking.n + siblings.n + priorAccepted.n
                }
              }
              const r = sqlite.prepare(sql).run(...args)
              const main = Number(r.changes ?? 0)
              return { meta: { changes: main === 0 ? 0 : main + extra } }
            },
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
CREATE TABLE appointment_proposals (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, booking_id TEXT,
  proposed_by TEXT NOT NULL, proposed_to TEXT NOT NULL,
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  responded_at TEXT, client_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX idx_appointment_one_accepted_per_booking
  ON appointment_proposals(booking_id) WHERE status = 'accepted' AND booking_id IS NOT NULL;
CREATE TABLE bookings (
  id TEXT PRIMARY KEY, source_type TEXT NOT NULL, source_id TEXT NOT NULL,
  project_id TEXT, quick_job_id TEXT, homeowner_id TEXT NOT NULL, pro_id TEXT NOT NULL,
  amount_cents INTEGER, scheduled_at TEXT, status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL DEFAULT 'open', homeowner_id TEXT, budget_cents INTEGER);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT,
  read_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE notification_preferences (user_id TEXT PRIMARY KEY, matrix TEXT, updated_at TEXT);
CREATE TABLE push_devices (user_id TEXT, token TEXT);
-- The production triggers, verbatim from migration 0066.
CREATE TRIGGER trg_appointment_accept_before
BEFORE UPDATE OF status ON appointment_proposals
WHEN NEW.status = 'accepted' AND OLD.status = 'pending'
BEGIN
  SELECT RAISE(ABORT, 'Appointment has no booking')
  WHERE NEW.booking_id IS NULL;
  SELECT RAISE(ABORT, 'Booking is not active')
  WHERE NOT EXISTS (
    SELECT 1 FROM bookings
    WHERE id = NEW.booking_id
      AND status IN ('confirmed', 'in_progress')
      AND (
        (homeowner_id = NEW.proposed_by AND pro_id = NEW.proposed_to)
        OR
        (homeowner_id = NEW.proposed_to AND pro_id = NEW.proposed_by)
      )
  );
  SELECT RAISE(ABORT, 'Newer appointment already accepted')
  WHERE EXISTS (
    SELECT 1 FROM appointment_proposals
    WHERE booking_id = NEW.booking_id
      AND status = 'accepted'
      AND created_at > NEW.created_at
  );
  UPDATE appointment_proposals
  SET status = 'superseded'
  WHERE booking_id = NEW.booking_id
    AND status = 'accepted';
END;
CREATE TRIGGER trg_appointment_accept_after
AFTER UPDATE OF status ON appointment_proposals
WHEN NEW.status = 'accepted' AND OLD.status = 'pending'
BEGIN
  UPDATE bookings
  SET scheduled_at = NEW.starts_at
  WHERE id = NEW.booking_id;
  UPDATE appointment_proposals
  SET status = 'superseded'
  WHERE booking_id = NEW.booking_id
    AND id != NEW.id
    AND status = 'pending';
END;
`

function setup(countTriggerWrites: boolean) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  const db = d1(sqlite, countTriggerWrites) as unknown as D1Database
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
const tokA = 'tok-user-a'
const tokB = 'tok-user-b'

async function seedTwoProposals(s: ReturnType<typeof setup>) {
  // One proposal through the real API (it resolves the active booking)…
  const p = await call(s.app, s.env, s.ctx, 'POST', '/api/conversations/conv-1/appointment-proposals', tokB,
    { starts_at: future(30), ends_at: future(31), client_id: 'acc-1' })
  assert.equal(p.status, 201)
  const pj = (await p.json()) as any
  await Promise.all(s.captured.splice(0))
  // …and a second pending proposal on the same booking, inserted
  // directly (a second sender-side proposal would supersede the first
  // at propose time; two pendings coexist when one arrives by counter
  // races — the accept trigger must supersede it).
  s.sqlite.prepare(
    `INSERT INTO appointment_proposals (id, conversation_id, booking_id, proposed_by, proposed_to, starts_at, ends_at, status)
     VALUES ('p-sibling', 'conv-1', 'bk-1', 'user-b', 'user-a', ?, ?, 'pending')`,
  ).run(future(40), future(41))
  return pj.proposal_id as string
}

for (const counting of [false, true]) {
  test(`accept lands and reports success (trigger-counting runtime: ${counting})`, async () => {
    const s = setup(counting)
    const pid = await seedTwoProposals(s)

    const res = await call(s.app, s.env, s.ctx, 'POST', `/api/conversations/conv-1/appointment-proposals/${pid}/accept`, tokA)
    assert.equal(res.status, 200)
    const j = (await res.json()) as any
    assert.equal(j.ok, true)
    assert.equal(j.status, 'accepted')
    await Promise.all(s.captured.splice(0))

    const prop = s.sqlite.prepare('SELECT status FROM appointment_proposals WHERE id = ?').get(pid) as { status: string }
    assert.equal(prop.status, 'accepted')
    const sibling = s.sqlite.prepare('SELECT status FROM appointment_proposals WHERE id = ?').get('p-sibling') as { status: string }
    assert.equal(sibling.status, 'superseded')
    const booking = s.sqlite.prepare('SELECT scheduled_at FROM bookings WHERE id = ?').get('bk-1') as { scheduled_at: string }
    assert.ok(booking.scheduled_at, 'booking stamped by the after-trigger')
    const notes = s.sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 'user-b' AND type = 'appointment_accepted'").get() as { n: number }
    assert.equal(notes.n, 1)

    // A second accept of the same proposal is a truthful 409.
    const again = await call(s.app, s.env, s.ctx, 'POST', `/api/conversations/conv-1/appointment-proposals/${pid}/accept`, tokA)
    assert.equal(again.status, 409)
  })
}

test('accept guards still hold under trigger-counting', async () => {
  const s = setup(true)
  const pid = await seedTwoProposals(s)

  // The proposer cannot accept their own proposal.
  const wrong = await call(s.app, s.env, s.ctx, 'POST', `/api/conversations/conv-1/appointment-proposals/${pid}/accept`, tokB)
  assert.equal(wrong.status, 403)

  // Once the booking is finished, accept is refused before any update.
  s.sqlite.prepare("UPDATE bookings SET status = 'completed' WHERE id = 'bk-1'").run()
  const late = await call(s.app, s.env, s.ctx, 'POST', `/api/conversations/conv-1/appointment-proposals/${pid}/accept`, tokA)
  assert.equal(late.status, 409)
  const err = (await late.json()) as { error: string }
  assert.match(err.error, /no longer active/i)
  const prop = s.sqlite.prepare('SELECT status FROM appointment_proposals WHERE id = ?').get(pid) as { status: string }
  assert.equal(prop.status, 'pending')
})
