import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-ignore node:sqlite is a Node 22.5+ builtin without bundled types here.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
// @ts-ignore importing the worker entry with its .ts extension (tsx resolves it)
import worker from './index.ts'

// #141: Realtors were locked out of Junk It entirely — every owner door
// was homeowner-only while normal projects accept realtors. The owner
// doors now take ('homeowner', 'realtor'); pro doors stay pro-only.
const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, password_hash TEXT, password_salt TEXT, full_name TEXT, status TEXT DEFAULT 'active', email_verified_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT, deleted_at TEXT, address TEXT);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE junk_it_requests (id TEXT PRIMARY KEY, owner_id TEXT, pro_id TEXT, status TEXT DEFAULT 'active', description TEXT, photo_keys TEXT DEFAULT '[]', address TEXT, lat REAL, lng REAL, access TEXT, stairs INTEGER DEFAULT 0, heavy INTEGER DEFAULT 0, quantity TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', expires_at TEXT, accepted_at TEXT, completed_at TEXT, cancelled_at TEXT, pickup_zip TEXT, chosen_bid_id TEXT, agreed_price_cents INTEGER);`)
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
function user(id: string, role: string, tok: string) {
  db.prepare('INSERT INTO users (id, role, email, full_name, email_verified_at) VALUES (?, ?, ?, ?, ?)').run(id, role, id + '@example.com', id, '2026-01-01T00:00:00.000Z')
  db.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run('s-' + id, id, hash(tok), '2099-01-01T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
  return tok
}
const env = { DB: d1(db), WORKER_ENV: 'local' } as any // local skips the canonical-host 301
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const call = (method: string, path: string, tok?: string) =>
  worker.fetch(new Request('http://t' + path, { method, headers: tok ? { authorization: 'Bearer ' + tok } : {} }), env, ctx)

const realtor = user('realtor-141', 'realtor', 'tok-realtor-141')
const pro = user('pro-141', 'pro', 'tok-pro-141')

test('#141: a realtor passes the Junk It create gate (photo rule answers, not 403)', async () => {
  const res = await call('POST', '/api/junk-it', realtor)
  assert.equal(res.status, 400) // reached the handler: "add at least one photo"
})

test('#141: a pro is still refused at the owner create door', async () => {
  const res = await call('POST', '/api/junk-it', pro)
  assert.equal(res.status, 403)
})

test('#141: a realtor gets their own (empty) Junk It list, not a 403', async () => {
  const res = await call('GET', '/api/junk-it', realtor)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.deepEqual(body.junk_it, [])
})

test('#141: a realtor gets their own (empty) /junk-it/mine list', async () => {
  const res = await call('GET', '/api/junk-it/mine', realtor)
  assert.equal(res.status, 200)
})
