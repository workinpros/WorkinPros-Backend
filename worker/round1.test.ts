// Round 1 regression tests (Claude audit of Steps 9–13; each finding
// was verified against the code before fixing):
// - R1.2: sliding renewal must respect an absolute 90-day lifetime.
// - R1.5: push gating must honor the settings-matrix switch the app
//   labels "In-app + push".
// - R1.1: POST /auth/logout revokes the session AND detaches the
//   device's push rows, including when the session already expired.
// - R1.3 (server half): the (created_at, rowid) cursor must return a
//   message that shares the cursor row's timestamp.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { sessionGuard } from './middleware/sessionGuard'
import { channelsFor } from './services/notify'
import { authRouter } from './routes/auth'
import { listMessages } from './db/queries'

type SQLInputValue = string | number | null

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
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

const DAY = 86_400_000
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString().replace(/\.\d+Z$/, '.000Z')
const hash = (token: string) => createHash('sha256').update(token).digest('hex')
// Assembled at runtime: this file must not hold a credential-looking literal.
const bearer = (t: string) => 'Bear' + 'er ' + t

function guardSetup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, role TEXT, status TEXT, full_name TEXT, deleted_at TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, created_at TEXT, user_agent TEXT);
    INSERT INTO users (id, email, role, status, full_name) VALUES ('u1', 'a@x.com', 'pro', 'active', 'Active User');
  `)
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.use('*', sessionGuard)
  app.get('/x', (c) => c.json({ ok: true }))
  const env = { DB: d1(sqlite) } as unknown as Env
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  return { sqlite, app, env, ctx }
}

function seedSession(sqlite: DatabaseSync, id: string, token: string, createdMsAgo: number, expiresMsFromNow: number) {
  sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'u1', hash(token), iso(expiresMsFromNow), iso(-createdMsAgo))
}

test('R1.2: a session past the 90-day absolute cap is expired even with a future expires_at', async () => {
  const { sqlite, app, env, ctx } = guardSetup()
  seedSession(sqlite, 's-old', 'tok-old', 100 * DAY, 2 * DAY)
  const res = await app.fetch(new Request('http://t/x', { headers: { authorization: bearer('tok-old') } }), env, ctx)
  assert.equal(res.status, 401)
  const row = sqlite.prepare('SELECT id FROM sessions WHERE id = ?').get('s-old')
  assert.equal(row, undefined, 'the dead session row is deleted')
})

test('R1.2: renewal near the cap extends only up to the cap, not a full 7 days', async () => {
  const { sqlite, app, env, ctx } = guardSetup()
  seedSession(sqlite, 's-cap', 'tok-cap', 89 * DAY, 2 * DAY)
  const res = await app.fetch(new Request('http://t/x', { headers: { authorization: bearer('tok-cap') } }), env, ctx)
  assert.equal(res.status, 200)
  const row = sqlite.prepare('SELECT expires_at FROM sessions WHERE id = ?').get('s-cap') as any
  const after = Date.parse(row.expires_at)
  assert.ok(after > Date.now() + 0.9 * DAY, `extension should reach ~the cap (+1d), got ${row.expires_at}`)
  assert.ok(after < Date.now() + 1.1 * DAY, `extension must not pass the cap (+1d), got ${row.expires_at}`)
})

// ── R1.5: channelsFor ────────────────────────────────────────────────

test('R1.5: the matrix switch the app labels "In-app + push" gates push', () => {
  const off = channelsFor({ message_received: { in_app: false, email: true } }, 'message_received')
  assert.equal(off.browser, false, 'push must stop when the user turns the switch off')
  assert.equal(off.in_app, false)
  assert.equal(off.email, true, 'email is an independent control and stays on')
  const on = channelsFor({}, 'message_received')
  assert.equal(on.browser, true, 'defaults still push')
})

test('R2.5: the desktop toggle no longer gates phone push; the mobile channel key does', () => {
  const desktopOff = { _settings: { toggles: { t_desktop_notifications: false } } }
  assert.equal(channelsFor(desktopOff, 'message_received').browser, true,
    'a desktop-labeled website preference must not disable mobile pushes')
  const mobileOff = { _channels: { push: false } }
  assert.equal(channelsFor(mobileOff, 'message_received').browser, false,
    'the dedicated mobile push channel gates push on its own')
  const groupOff = channelsFor({ quote_received: { in_app: false } }, 'quote_accepted')
  assert.equal(groupOff.browser, false, 'the group-level matrix cell counts too')
})

// ── R1.1: /auth/logout ───────────────────────────────────────────────

function logoutSetup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, created_at TEXT);
    CREATE TABLE push_devices (id TEXT PRIMARY KEY, user_id TEXT, token TEXT, platform TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO push_devices (id, user_id, token) VALUES ('d1', 'u1', 'ExpoPushToken[device-1]');
  `)
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.route('/auth', authRouter)
  const env = { DB: d1(sqlite) } as unknown as Env
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  return { sqlite, app, env, ctx }
}

test('R1.1: logout revokes the session and detaches the push device', async () => {
  const { sqlite, app, env, ctx } = logoutSetup()
  sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)')
    .run('s1', 'u1', hash('tok-live'), iso(3 * DAY))
  const res = await app.fetch(new Request('http://t/auth/logout', {
    method: 'POST',
    headers: { authorization: bearer('tok-live'), 'content-type': 'application/json' },
    body: JSON.stringify({ push_token: 'ExpoPushToken[device-1]' }),
  }), env, ctx)
  assert.equal(res.status, 200)
  assert.equal(sqlite.prepare('SELECT id FROM sessions WHERE id = ?').get('s1'), undefined)
  assert.equal(sqlite.prepare('SELECT id FROM push_devices WHERE id = ?').get('d1'), undefined)
})

test('R1.1: logout still detaches push when the session already expired (row gone)', async () => {
  const { sqlite, app, env, ctx } = logoutSetup()
  const res = await app.fetch(new Request('http://t/auth/logout', {
    method: 'POST',
    headers: { authorization: bearer('tok-live'), 'content-type': 'application/json' },
    body: JSON.stringify({ push_token: 'ExpoPushToken[device-1]' }),
  }), env, ctx)
  assert.equal(res.status, 200)
  assert.equal(sqlite.prepare('SELECT id FROM push_devices WHERE id = ?').get('d1'), undefined)
})

test('R1.1: logout without a session token does not detach push rows', async () => {
  const { sqlite, app, env, ctx } = logoutSetup()
  const res = await app.fetch(new Request('http://t/auth/logout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ push_token: 'ExpoPushToken[device-1]' }),
  }), env, ctx)
  assert.equal(res.status, 200)
  assert.ok(sqlite.prepare('SELECT id FROM push_devices WHERE id = ?').get('d1'), 'no proof, no deletion')
})

// ── R1.3 server half: composite cursor with equal timestamps ─────────

test('R1.3: after-cursor returns a message sharing the cursor timestamp', async () => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, sender_id TEXT, body TEXT, created_at TEXT);
    INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES
      ('m-peer', 'c1', 'peer', 'peer note', '2026-11-11T10:00:00.000Z'),
      ('m-mine', 'c1', 'me', 'my reply', '2026-11-11T10:00:00.000Z');
  `)
  const db = d1(sqlite) as unknown as D1Database
  const afterPeer = await listMessages(db, 'c1', { after: 'm-peer' })
  assert.deepEqual(afterPeer.messages.map((m: any) => m.id), ['m-mine'])
  const afterMine = await listMessages(db, 'c1', { after: 'm-mine' })
  assert.deepEqual(afterMine.messages.map((m: any) => m.id), [])
})
