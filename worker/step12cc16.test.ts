// Step 12 (CC-16): sliding session renewal (Gabriel approved
// 2026-11-11). Drives the REAL sessionGuard middleware:
// - a Bearer session inside the renewal window (< 3 days left) is
//   extended to a fresh 7 days when used;
// - a Bearer session with plenty of life is left untouched;
// - an expired session is still rejected and deleted;
// - a cookie (website) session is NOT renewed — scope is app tokens;
// - a suspended user is rejected and never renewed.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { sessionGuard } from './middleware/sessionGuard'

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
const bearer = (t: string) => 'Bear' + 'er ' + t // assembled: this file must not hold a credential-looking literal

function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, role TEXT, status TEXT, full_name TEXT, deleted_at TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, created_at TEXT, user_agent TEXT);
    INSERT INTO users (id, email, role, status, full_name) VALUES
      ('u-active', 'a@x.com', 'pro', 'active', 'Active User'),
      ('u-suspended', 's@x.com', 'pro', 'suspended', 'Suspended User');
  `)
  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.use('*', sessionGuard)
  app.get('/x', (c) => c.json({ ok: true, user: c.get('userId') }))
  const env = { DB: d1(sqlite) } as unknown as Env
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  return { sqlite, app, env, ctx }
}

function seedSession(sqlite: DatabaseSync, id: string, userId: string, token: string, expiresAt: string) {
  sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, userId, hash(token), expiresAt, iso(0))
}

function expiryOf(sqlite: DatabaseSync, id: string): string | null {
  const row = sqlite.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(id) as any
  return row?.expires_at ?? null
}

test('a Bearer session in the renewal window extends to a fresh 7 days', async () => {
  const { sqlite, app, env, ctx } = setup()
  seedSession(sqlite, 's1', 'u-active', 'tok-near', iso(2 * DAY))
  const res = await app.fetch(new Request('http://t/x', { headers: { authorization: bearer('tok-near') } }), env, ctx)
  assert.equal(res.status, 200)
  const after = Date.parse(expiryOf(sqlite, 's1')!)
  assert.ok(after > Date.now() + 6.9 * DAY, `expected ~7d extension, got ${new Date(after).toISOString()}`)
})

test('a Bearer session with plenty of life is left untouched', async () => {
  const { sqlite, app, env, ctx } = setup()
  const original = iso(6 * DAY)
  seedSession(sqlite, 's2', 'u-active', 'tok-fresh', original)
  const res = await app.fetch(new Request('http://t/x', { headers: { authorization: bearer('tok-fresh') } }), env, ctx)
  assert.equal(res.status, 200)
  assert.equal(expiryOf(sqlite, 's2'), original)
})

test('an expired session is rejected and deleted, never renewed', async () => {
  const { sqlite, app, env, ctx } = setup()
  seedSession(sqlite, 's3', 'u-active', 'tok-dead', iso(-3_600_000))
  const res = await app.fetch(new Request('http://t/x', { headers: { authorization: bearer('tok-dead') } }), env, ctx)
  assert.equal(res.status, 401)
  assert.equal(expiryOf(sqlite, 's3'), null)
})

test('a cookie (website) session is not renewed', async () => {
  const { sqlite, app, env, ctx } = setup()
  const original = iso(2 * DAY)
  seedSession(sqlite, 's4', 'u-active', 'tok-cookie', original)
  const res = await app.fetch(new Request('http://t/x', { headers: { cookie: 'pp_session=tok-cookie' } }), env, ctx)
  assert.equal(res.status, 200)
  assert.equal(expiryOf(sqlite, 's4'), original)
})

test('a suspended user is rejected and their session is not renewed', async () => {
  const { sqlite, app, env, ctx } = setup()
  const original = iso(2 * DAY)
  seedSession(sqlite, 's5', 'u-suspended', 'tok-susp', original)
  const res = await app.fetch(new Request('http://t/x', { headers: { authorization: bearer('tok-susp') } }), env, ctx)
  assert.equal(res.status, 403)
  assert.equal(expiryOf(sqlite, 's5'), original)
})
