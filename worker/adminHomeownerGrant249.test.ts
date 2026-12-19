// #249 (Gabriel ruled Dec 19, 2026): the manual 'homeowner plus' admin
// grant is removed. Homeowners are free; there is no homeowner plan to
// grant or switch to. Pro/Realtor grants and plan changes keep working.
// Route-level tests in the p453Money.test.ts style: full migration
// chain + the real admin router. No network, no real money.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { adminRouter } from './routes/admin'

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
      return stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes ?? 0) } }))
    },
  }
}

function fresh() {
  const sqlite = new DatabaseSync(':memory:')
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
  }
  return { sqlite, db: d1(sqlite) as unknown as D1Database }
}

const iso = (ms: number) => new Date(ms).toISOString()

function envFor(db: D1Database) {
  return {
    DB: db,
    WORKER_ENV: 'staging',
    PUBLIC_ORIGIN: 'http://localhost',
    STRIPE_SECRET_KEY: 'sk_' + 'test_249_fixture',
    STRIPE_PRICE_PRO: 'price_monthly',
    STRIPE_PRICE_REALTOR: 'price_realtor',
  } as any
}

async function seedUser(sqlite: DatabaseSync, id: string, role: string) {
  const now = iso(Date.now())
  sqlite.prepare(
    'INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, role, id + '@example.com', 'x', 'x', 'Person ' + id, 'active', now)
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('s-' + id, id, await hashToken('sess-' + id), iso(Date.now() + 86_400_000), now)
}

async function seedAdmin(sqlite: DatabaseSync) {
  await seedUser(sqlite, 'admin249', 'admin')
  sqlite.prepare(
    'INSERT INTO admin_permissions (user_id, title, permissions, is_owner, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('admin249', 'Owner', '[]', 1, iso(Date.now()))
}

const jsonReq = (id: string, method: string, body?: unknown) => ({
  method,
  headers: { Authorization: 'Bearer sess-' + id, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
  body: body === undefined ? undefined : JSON.stringify(body),
})

function subCount(sqlite: DatabaseSync, userId: string): number {
  const row = sqlite.prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?').get(userId) as { n: number }
  return Number(row.n)
}

test('#249: an admin cannot grant a plan to a homeowner — default or homeowner_plus', async () => {
  const { sqlite, db } = fresh()
  await seedAdmin(sqlite)
  await seedUser(sqlite, 'home249', 'homeowner')
  const env = envFor(db)

  const byDefault = await adminRouter.request('/subscriptions/home249/grant', jsonReq('admin249', 'POST', { days: 365 }), env)
  assert.equal(byDefault.status, 400)
  const body = await byDefault.json() as any
  assert.match(String(body.error), /Homeowners are free/)

  const explicit = await adminRouter.request('/subscriptions/home249/grant', jsonReq('admin249', 'POST', { days: 365, plan: 'homeowner_plus' }), env)
  assert.equal(explicit.status, 400)
  assert.equal(subCount(sqlite, 'home249'), 0)
  sqlite.close()
})

test('#249: homeowner_plus is no longer a settable plan for any role', async () => {
  const { sqlite, db } = fresh()
  await seedAdmin(sqlite)
  await seedUser(sqlite, 'pro249', 'pro')
  const env = envFor(db)

  const change = await adminRouter.request('/subscriptions/pro249/change-plan', jsonReq('admin249', 'POST', { plan: 'homeowner_plus' }), env)
  assert.equal(change.status, 400)
  const body = await change.json() as any
  assert.match(String(body.error), /Invalid plan/)
  assert.doesNotMatch(String(body.error), /homeowner_plus/)
  sqlite.close()
})

test('#249: a Pro grant still works exactly as before', async () => {
  const { sqlite, db } = fresh()
  await seedAdmin(sqlite)
  await seedUser(sqlite, 'pro249', 'pro')
  const env = envFor(db)

  const grant = await adminRouter.request('/subscriptions/pro249/grant', jsonReq('admin249', 'POST', { days: 30 }), env)
  assert.equal(grant.status, 200)
  const body = await grant.json() as any
  assert.equal(body.ok, true)
  assert.equal(subCount(sqlite, 'pro249'), 1)
  const row = sqlite.prepare('SELECT plan FROM subscriptions WHERE user_id = ?').get('pro249') as { plan: string }
  assert.equal(row.plan, 'pro_monthly')
  sqlite.close()
})
