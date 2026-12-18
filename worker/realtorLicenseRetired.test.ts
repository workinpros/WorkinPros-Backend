import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { adminRouter } from './routes/admin'

// p367 (Gabriel, Dec 14 2026): the Realtor license system was removed
// entirely on Nov 24. A legacy realtor verification row must not be
// approvable, deniable, or revokable through the admin API — no mutation,
// no notification, no license email. The Pro Profile Verified flow is
// untouched.

const migrationsDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'db/migrations')
const FUTURE = '2099-01-01T00:00:00.000Z'

function d1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async first<T>() {
              return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null
            },
            async all<T>() {
              return { results: sqlite.prepare(sql).all(...args) as T[] }
            },
            async run() {
              const info = sqlite.prepare(sql).run(...args)
              return { meta: { changes: Number(info.changes ?? 0) } }
            },
          }
        },
      }
    },
    async batch(stmts: Array<{ run: () => Promise<{ meta?: { changes?: number } }> }>) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const results = []
        for (const stmt of stmts) results.push(await stmt.run())
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        try { sqlite.exec('ROLLBACK') } catch { /* already aborted */ }
        throw err
      }
    },
  }
}

function openDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = OFF')
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(migrationsDir, file), 'utf8'))
  }
  sqlite.exec('PRAGMA foreign_keys = ON')
  return { sqlite, db: d1(sqlite) }
}

async function addUser(sqlite: DatabaseSync, id: string, role: string, email: string) {
  sqlite.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, status, auth_provider)
     VALUES (?, ?, ?, 'hash', 'salt', ?, 'active', 'password')`,
  ).run(id, role, email, id)
  const tok = 'tok_' + id
  sqlite.prepare(
    'INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
  ).run('sess_' + id, id, await hashToken(tok), FUTURE)
  return tok
}

async function call(pathName: string, tok: string, env: object, body: object) {
  const res = await adminRouter.request(pathName, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, env)
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
}

function count(sqlite: DatabaseSync, sql: string, ...args: SQLInputValue[]): number {
  return (sqlite.prepare(sql).get(...args) as { n: number }).n
}

async function seed() {
  const { sqlite, db } = openDb()
  const env = { DB: db, WORKER_ENV: 'local' }
  const adminTok = await addUser(sqlite, 'admin-1', 'admin', 'admin@example.com')
  sqlite.prepare(
    `INSERT INTO admin_permissions (user_id, title, permissions, is_owner) VALUES (?, 'Staff', ?, 0)`,
  ).run('admin-1', JSON.stringify(['verifications']))
  return { sqlite, env, adminTok }
}

test('legacy realtor verification cannot be approved, denied, or revoked', async () => {
  const { sqlite, env, adminTok } = await seed()
  await addUser(sqlite, 'realtor-1', 'realtor', 'realtor@example.com')
  sqlite.prepare(`INSERT INTO realtor_profiles (user_id, verified_status) VALUES ('realtor-1', 'none')`).run()
  sqlite.prepare(
    `INSERT INTO pro_verifications (id, user_id, tier, status) VALUES ('v-realtor', 'realtor-1', 1, 'pending')`,
  ).run()
  await addUser(sqlite, 'realtor-2', 'realtor', 'realtor2@example.com')
  sqlite.prepare(`INSERT INTO realtor_profiles (user_id, verified_status) VALUES ('realtor-2', 'approved')`).run()
  sqlite.prepare(
    `INSERT INTO pro_verifications (id, user_id, tier, status) VALUES ('v-realtor-approved', 'realtor-2', 1, 'approved')`,
  ).run()

  for (const [pathName, body] of [
    ['/verifications/v-realtor/approve', { notes: 'legacy' }],
    ['/verifications/v-realtor/deny', { notes: 'legacy' }],
    ['/verifications/v-realtor-approved/deny', { notes: 'legacy', revoke: true }],
  ] as Array<[string, object]>) {
    const res = await call(pathName, adminTok, env, body)
    assert.equal(res.status, 409, pathName)
  }

  const pending = sqlite.prepare(`SELECT status, reviewer_id, notes, reviewed_at FROM pro_verifications WHERE id = 'v-realtor'`).get() as Record<string, unknown>
  assert.deepEqual({ ...pending }, { status: 'pending', reviewer_id: null, notes: null, reviewed_at: null })
  const approved = sqlite.prepare(`SELECT status FROM pro_verifications WHERE id = 'v-realtor-approved'`).get() as { status: string }
  assert.equal(approved.status, 'approved')
  assert.equal((sqlite.prepare(`SELECT verified_status FROM realtor_profiles WHERE user_id = 'realtor-1'`).get() as { verified_status: string }).verified_status, 'none')
  assert.equal((sqlite.prepare(`SELECT verified_status FROM realtor_profiles WHERE user_id = 'realtor-2'`).get() as { verified_status: string }).verified_status, 'approved')
  assert.equal(count(sqlite, `SELECT COUNT(*) AS n FROM notifications WHERE user_id IN ('realtor-1', 'realtor-2')`), 0)
  assert.equal(count(sqlite, `SELECT COUNT(*) AS n FROM admin_actions WHERE target_id IN ('v-realtor', 'v-realtor-approved')`), 0)
})

test('pro verification approve still works', async () => {
  const { sqlite, env, adminTok } = await seed()
  await addUser(sqlite, 'pro-1', 'pro', 'pro@example.com')
  sqlite.prepare(`INSERT INTO pro_profiles (user_id, business_name) VALUES ('pro-1', 'Pat Pro LLC')`).run()
  sqlite.prepare(
    `INSERT INTO pro_verifications (id, user_id, tier, status) VALUES ('v-pro', 'pro-1', 1, 'pending')`,
  ).run()

  const res = await call('/verifications/v-pro/approve', adminTok, env, {})
  assert.equal(res.status, 200)
  assert.equal((sqlite.prepare(`SELECT status FROM pro_verifications WHERE id = 'v-pro'`).get() as { status: string }).status, 'approved')
  const profile = sqlite.prepare(`SELECT verified_status, verified_tier FROM pro_profiles WHERE user_id = 'pro-1'`).get() as Record<string, unknown>
  assert.deepEqual({ ...profile }, { verified_status: 'approved', verified_tier: 1 })
  assert.equal(count(sqlite, `SELECT COUNT(*) AS n FROM notifications WHERE user_id = 'pro-1' AND type = 'verification_approved'`), 1)
})
