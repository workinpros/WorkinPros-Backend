// p454 (Dec 17 deep audit, Batch 3 safety/privacy/blocks): behavior
// tests for items 56, 57, 151, 152, 184 against the real routers with
// an in-memory sqlite D1, in the style of appointmentAccept.test.ts.
// Source guards pin the remaining p454 invariants (59, 60, 63, 65,
// 150, 153, 154, 177, 185) where the behavior surface is an SQL shape
// or a cross-router gate.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { hashToken } from './auth/session'
import { authRouter } from './routes/auth'
import { messagesRouter } from './routes/messages'
import { paymentsRouter } from './routes/payments'
import { realtorsRouter } from './routes/realtors'

const here = dirname(fileURLToPath(import.meta.url))
const src = (rel: string) => readFileSync(join(here, rel), 'utf8')

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: SQLInputValue[]) => ({
        sql, args,
        async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes ?? 0) } } },
        async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
        async all() { return { results: sqlite.prepare(sql).all(...args) } },
      })
      return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
    },
    async batch(stmts: { sql: string; args: SQLInputValue[] }[]) {
      return stmts.map((st) => ({ meta: { changes: Number(sqlite.prepare(st.sql).run(...st.args).changes ?? 0) } }))
    },
  }
}

const SCHEMA = `
CREATE TABLE users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL, full_name TEXT,
  phone TEXT, address TEXT, avatar_key TEXT, status TEXT NOT NULL DEFAULT 'active',
  password_hash TEXT, password_salt TEXT, twofa_enabled INTEGER DEFAULT 0,
  email_verified_at TEXT, auth_provider TEXT DEFAULT 'password',
  pro_signup_payment_required INTEGER DEFAULT 0, deleted_at TEXT,
  stripe_customer_id TEXT, apple_sub TEXT, referred_by_representative_id TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT
);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at TEXT, created_at TEXT, user_agent TEXT, ip TEXT);
CREATE TABLE twofa_codes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL, token_hash TEXT, purpose TEXT NOT NULL, attempts INTEGER DEFAULT 0, expires_at TEXT, used_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE push_devices (id TEXT PRIMARY KEY, user_id TEXT, token TEXT, platform TEXT, created_at TEXT, updated_at TEXT, UNIQUE(user_id, token));
CREATE TABLE security_events (id TEXT PRIMARY KEY, kind TEXT, ip TEXT, email TEXT, user_id TEXT, path TEXT, detail TEXT, created_at TEXT);
CREATE TABLE blocked_users (blocker_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (blocker_id, blocked_id));
CREATE TABLE conversations (id TEXT PRIMARY KEY, participant_a TEXT NOT NULL, participant_b TEXT NOT NULL, project_id TEXT, booking_id TEXT, last_message_at TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sender_id TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', attachment_key TEXT, attachment_mime TEXT, attachment_name TEXT, read_at TEXT, client_id TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE appointment_proposals (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, booking_id TEXT, proposed_by TEXT NOT NULL, proposed_to TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', responded_at TEXT, client_id TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE bookings (id TEXT PRIMARY KEY, source_type TEXT NOT NULL, source_id TEXT NOT NULL, project_id TEXT, quick_job_id TEXT, junk_it_id TEXT, homeowner_id TEXT NOT NULL, pro_id TEXT NOT NULL, amount_cents INTEGER, scheduled_at TEXT, status TEXT NOT NULL DEFAULT 'confirmed', cancel_reason TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT);
CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, category TEXT, status TEXT NOT NULL DEFAULT 'open', address TEXT, description TEXT, photo_keys TEXT DEFAULT '[]', created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE quotes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, pro_id TEXT NOT NULL, amount_cents INTEGER, status TEXT NOT NULL DEFAULT 'sent', created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT);
CREATE TABLE quick_jobs (id TEXT PRIMARY KEY, owner_id TEXT, status TEXT NOT NULL DEFAULT 'open');
CREATE TABLE quick_job_bids (id TEXT PRIMARY KEY, quick_job_id TEXT NOT NULL, pro_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'sent');
CREATE TABLE notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT, read_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE notification_preferences (user_id TEXT PRIMARY KEY, matrix TEXT, updated_at TEXT);
CREATE TABLE payment_links (user_id TEXT NOT NULL, method TEXT NOT NULL, handle TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (user_id, method));
CREATE TABLE chat_payments (id TEXT PRIMARY KEY, conversation_id TEXT, from_user_id TEXT NOT NULL, to_user_id TEXT NOT NULL, amount_cents INTEGER, method TEXT, status TEXT, stripe_payment_intent_id TEXT, kind TEXT DEFAULT 'send', created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT, categories TEXT, service_area_zip TEXT, visibility TEXT, bio TEXT, verified_status TEXT, logo_key TEXT);
CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, brokerage TEXT, areas_served TEXT, visibility TEXT, verified_status TEXT, photo_key TEXT, headline TEXT, visibility_chosen_at TEXT);
CREATE TABLE subscriptions (user_id TEXT PRIMARY KEY, status TEXT, current_period_end TEXT, stripe_customer_id TEXT, stripe_subscription_id TEXT);
CREATE TABLE realtor_consult_requests (id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, homeowner_id TEXT NOT NULL, requested_at TEXT NOT NULL, note TEXT, interest TEXT, listing_id TEXT, status TEXT NOT NULL DEFAULT 'pending', reminder_sent_at TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT);
CREATE TABLE realtor_listings (id TEXT PRIMARY KEY, realtor_id TEXT, title TEXT, cover_key TEXT, price_label TEXT);
CREATE TABLE deadlines (id TEXT PRIMARY KEY, transaction_id TEXT, kind TEXT, label TEXT, due_at TEXT, is_done INTEGER DEFAULT 0);
CREATE TABLE transactions (id TEXT PRIMARY KEY, realtor_id TEXT, status TEXT NOT NULL DEFAULT 'active', property_address TEXT);
CREATE TABLE realtor_leads (id TEXT PRIMARY KEY, realtor_id TEXT NOT NULL, user_id TEXT, name TEXT, contact TEXT, intent TEXT, message TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z');
`

async function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  const db = d1(sqlite) as unknown as D1Database
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.route('/api/auth', authRouter)
  app.route('/api', messagesRouter)
  app.route('/api', paymentsRouter)
  app.route('/api', realtorsRouter)
  const env = { DB: db } as unknown as Env
  const captured: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => { captured.push(p) }, passThroughOnException: () => {} } as unknown as ExecutionContext
  const user = async (id: string, role: string, email: string, extra: Record<string, unknown> = {}) => {
    sqlite.prepare('INSERT INTO users (id, role, email, full_name, twofa_enabled) VALUES (?, ?, ?, ?, ?)')
      .run(id, role, email, id, Number(extra.twofa ?? 0))
    const token = `tok-${id}`
    sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)')
      .run(`s-${id}`, id, await hashToken(token), '2030-01-01T00:00:00.000Z')
    return token
  }
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const init: RequestInit = { method, headers: { authorization: `Bearer ${token}` } }
    if (body !== undefined) {
      ;(init.headers as any)['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await app.fetch(new Request(`http://t${path}`, init), env, ctx)
    await Promise.all(captured.splice(0)).catch(() => {})
    return res
  }
  return { sqlite, app, env, ctx, user, call }
}

const future = (h: number) => new Date(Date.now() + h * 3600_000).toISOString()
const past = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()

// ── 56: switching into a 2FA-protected sibling demands the code ─────────────
test('56: /auth/switch into a 2FA sibling returns twofa_required and rotates nothing', async () => {
  const s = await setup()
  const tokHome = await s.user('u-home', 'homeowner', 'person@example.com')
  await s.user('u-pro', 'pro', 'person@example.com', { twofa: 1 })
  await s.user('u-realtor', 'realtor', 'person@example.com')

  const res = await s.call('POST', '/api/auth/switch', tokHome, { role: 'pro' })
  assert.equal(res.status, 200)
  const j = (await res.json()) as any
  assert.equal(j.twofa_required, true)
  assert.ok(j.twofa_token, 'a login ticket is issued for the target')
  assert.equal(j.user, undefined, 'no session payload for the protected account')
  const sessions = s.sqlite.prepare('SELECT user_id, token_hash FROM sessions').all() as any[]
  const proSessions = sessions.filter((r) => r.user_id === 'u-pro')
  assert.equal(proSessions.length, 1, 'no NEW session minted for the 2FA account')
  assert.equal(proSessions[0].token_hash, await hashToken('tok-u-pro'), 'the seeded session is untouched')
  assert.ok(sessions.some((r) => r.user_id === 'u-home'), 'the original session was not rotated away')
  const ticket = s.sqlite.prepare("SELECT user_id, purpose FROM twofa_codes WHERE purpose = 'login'").get() as any
  assert.equal(ticket.user_id, 'u-pro')

  // Control: a sibling without 2FA still switches in one step.
  const ok = await s.call('POST', '/api/auth/switch', tokHome, { role: 'realtor' })
  assert.equal(ok.status, 200)
  const oj = (await ok.json()) as any
  assert.equal(oj.user.id, 'u-realtor')
})

// ── 57: chat payment handles need a job, and never cross a block ────────────
test('57: /payments/send with a conversation but no job reveals no handle', async () => {
  const s = await setup()
  const tokHome = await s.user('h1', 'homeowner', 'h1@example.com')
  await s.user('p1', 'pro', 'p1@example.com')
  s.sqlite.prepare('INSERT INTO conversations (id, participant_a, participant_b) VALUES (?, ?, ?)').run('c1', 'h1', 'p1')
  s.sqlite.prepare('INSERT INTO payment_links (user_id, method, handle) VALUES (?, ?, ?)').run('p1', 'venmo', 'pro-handle-57')

  const res = await s.call('POST', '/api/payments/send', tokHome, { to_user_id: 'p1', method: 'venmo', amount_cents: 500 })
  assert.equal(res.status, 403)
  const text = await res.text()
  assert.ok(!text.includes('pro-handle-57'), 'handle must not leak')
  const pays = s.sqlite.prepare('SELECT COUNT(*) AS n FROM chat_payments').get() as any
  assert.equal(pays.n, 0)
})

test('57: with a real job the send works; with a block it does not', async () => {
  const s = await setup()
  const tokHome = await s.user('h1', 'homeowner', 'h1@example.com')
  await s.user('p1', 'pro', 'p1@example.com')
  s.sqlite.prepare('INSERT INTO conversations (id, participant_a, participant_b) VALUES (?, ?, ?)').run('c1', 'h1', 'p1')
  s.sqlite.prepare('INSERT INTO payment_links (user_id, method, handle) VALUES (?, ?, ?)').run('p1', 'venmo', 'pro-handle-57')
  s.sqlite.prepare("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status) VALUES ('b1', 'quote', 'q1', 'h1', 'p1', 'confirmed')").run()

  const ok = await s.call('POST', '/api/payments/send', tokHome, { to_user_id: 'p1', method: 'venmo', amount_cents: 500 })
  assert.equal(ok.status, 201)
  const oj = (await ok.json()) as any
  assert.equal(oj.handle, 'pro-handle-57')

  s.sqlite.prepare('INSERT INTO blocked_users (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run('p1', 'h1', '2026-01-01T00:00:00.000Z')
  const blocked = await s.call('POST', '/api/payments/send', tokHome, { to_user_id: 'p1', method: 'venmo', amount_cents: 500 })
  assert.equal(blocked.status, 403)
  assert.equal(((await blocked.json()) as any).code, 'blocked')
})

// ── 151 + 152: proposal accept checks blocks and the clock ──────────────────
async function seedProposal(s: Awaited<ReturnType<typeof setup>>, startsAt: string) {
  const tokHome = await s.user('h1', 'homeowner', 'h1@example.com')
  await s.user('p1', 'pro', 'p1@example.com')
  s.sqlite.prepare('INSERT INTO conversations (id, participant_a, participant_b) VALUES (?, ?, ?)').run('c1', 'h1', 'p1')
  s.sqlite.prepare("INSERT INTO bookings (id, source_type, source_id, homeowner_id, pro_id, status) VALUES ('b1', 'quote', 'q1', 'h1', 'p1', 'confirmed')").run()
  s.sqlite.prepare("INSERT INTO appointment_proposals (id, conversation_id, booking_id, proposed_by, proposed_to, starts_at, ends_at, status) VALUES ('pr1', 'c1', 'b1', 'p1', 'h1', ?, ?, 'pending')")
    .run(startsAt, future(50))
  return tokHome
}

test('151: accepting a time proposal across a block is refused', async () => {
  const s = await setup()
  const tokHome = await seedProposal(s, future(48))
  s.sqlite.prepare('INSERT INTO blocked_users (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run('h1', 'p1', '2026-01-01T00:00:00.000Z')
  const res = await s.call('POST', '/api/conversations/c1/appointment-proposals/pr1/accept', tokHome)
  assert.equal(res.status, 403)
  assert.equal(((await res.json()) as any).code, 'blocked')
  const prop = s.sqlite.prepare('SELECT status FROM appointment_proposals WHERE id = ?').get('pr1') as any
  assert.equal(prop.status, 'pending')
})

test('152: accepting a proposal whose time already passed is refused', async () => {
  const s = await setup()
  const tokHome = await seedProposal(s, past(2))
  const res = await s.call('POST', '/api/conversations/c1/appointment-proposals/pr1/accept', tokHome)
  assert.equal(res.status, 409)
  const prop = s.sqlite.prepare('SELECT status FROM appointment_proposals WHERE id = ?').get('pr1') as any
  assert.equal(prop.status, 'pending')
  const booking = s.sqlite.prepare('SELECT scheduled_at FROM bookings WHERE id = ?').get('b1') as any
  assert.equal(booking.scheduled_at, null, 'booking was not moved into the past')
})

// ── 184: Request rows expose the homeowner email only after acceptance ──────
test('184: realtor request list nulls homeowner_email until accepted', async () => {
  const s = await setup()
  const tokRealtor = await s.user('r1', 'realtor', 'r1@example.com')
  await s.user('h1', 'homeowner', 'homeowner-secret@example.com')
  const ins = s.sqlite.prepare("INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, requested_at, interest, status) VALUES (?, 'r1', 'h1', '2027-01-01T00:00:00.000Z', 'buy', ?)")
  ins.run('req-pending', 'pending')
  ins.run('req-declined', 'declined')
  ins.run('req-accepted', 'accepted')

  const res = await s.call('GET', '/api/me/realtor-consult-requests', tokRealtor)
  assert.equal(res.status, 200)
  const j = (await res.json()) as any
  const byId = Object.fromEntries(j.requests.map((r: any) => [r.id, r]))
  // p455: the field is omitted entirely until acceptance (null or
  // absent both prove no email leaks).
  assert.ok(byId['req-pending'].homeowner_email == null)
  assert.ok(byId['req-declined'].homeowner_email == null)
  assert.equal(byId['req-accepted'].homeowner_email, 'homeowner-secret@example.com')
})

// ── Source guards for the rest of the batch ─────────────────────────────────
test('59 guard: job relationship counts only live quotes and bids', () => {
  const q = src('db/queries.ts')
  assert.match(q, /q\.status IN \('sent', 'accepted'\)/)
  assert.match(q, /bd\.status IN \('sent', 'accepted'\)/)
})

test('65 guard: 2FA resends never reset the guess counter', () => {
  const q = src('db/queries.ts')
  assert.doesNotMatch(q, /code_hash = \?, attempts = 0/)
  assert.match(q, /prior\?\.attempts \?\? 0/)
})

test('63 guard: deletion keeps the Dec 16 confirm-only contract (p458 revert)', () => {
  const a = src('routes/auth.ts')
  // p454's re-auth gate broke every real deletion (no client sends the
  // proof) — reverted in p458 after the Dec 17 production smoke.
  assert.doesNotMatch(a, /reauth_required/)
  assert.match(a, /delete\('\/me'[\s\S]{0,400}delete-account/)
})

test('150 guard: blocked peer card strips booking address and notes', () => {
  const m = src('routes/messages.ts')
  assert.match(m, /booking\.address = null/)
  assert.match(m, /booking\.notes = null/)
})

test('153/154 guard: Junk It offer answers and document sends check blocks', () => {
  const j = src('routes/junkIt.ts')
  assert.ok((j.match(/isBlockedEitherDirection\(c\.env\.DB, row\.owner_id, proId\)/g) ?? []).length >= 2)
  const d = src('routes/documents.ts')
  assert.ok((d.match(/isBlockedEitherDirection/g) ?? []).length >= 3)
})

test('177 guard: reports verify the target exists and dedupe open reports', () => {
  const f = src('routes/publicForms.ts')
  assert.match(f, /That item could not be found/)
  assert.match(f, /deduped: true/)
})

test('185 guard: a realtor lead opens the door for the realtor side only', () => {
  const q = src('db/queries.ts')
  assert.match(q, /lead\.realtor_id === fromId/)
})

test('60 guard: cold contact with a pro requires a listed pro profile', () => {
  const q = src('db/queries.ts')
  assert.match(q, /proIsColdContactListed/)
  assert.match(q, /return proIsColdContactListed\(db, toId\)/)
})

test('76 guard: a bare ByteRange key no longer marks a PDF signed', () => {
  const st = src('services/storage.ts')
  assert.match(st, /value\.has\(name\('Contents'\)\)/)
  assert.doesNotMatch(st, /if \(value\.has\(name\('ByteRange'\)\)\) signed = true/)
})
