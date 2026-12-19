// #71: the 18+ promise is required explicitly on signup entries.
// Unit-pins the shared helper, and route-pins /register's refusals
// (they return before any account is created — no rows, no email).
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { agePromiseError } from './agePromise'
import { authRouter } from '../routes/auth'

test('agePromiseError: either explicit form counts as sent', () => {
  assert.equal(agePromiseError({ age_18: true }), null)
  assert.equal(agePromiseError({ accept_terms: true }), null)
  assert.equal(agePromiseError({ age_18: true, accept_terms: true }), null)
})

test('agePromiseError: an explicit false is always refused', () => {
  assert.equal(agePromiseError({ age_18: false }), 'You must be 18 or older to use WorkinPros.')
  assert.equal(agePromiseError({ age_18: false, accept_terms: true }), 'You must be 18 or older to use WorkinPros.')
})

test('agePromiseError: a missing promise is refused', () => {
  assert.equal(agePromiseError({}), 'You must confirm you are 18 or older to sign up.')
  assert.equal(agePromiseError({ accept_terms: false }), 'You must confirm you are 18 or older to sign up.')
  assert.equal(agePromiseError(null), 'You must confirm you are 18 or older to sign up.')
  assert.equal(agePromiseError(undefined), 'You must confirm you are 18 or older to sign up.')
})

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
      sqlite.exec('BEGIN')
      try {
        const out = stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes ?? 0) } }))
        sqlite.exec('COMMIT')
        return out
      } catch (e) { sqlite.exec('ROLLBACK'); throw e }
    },
  }
}

const sqlite = new DatabaseSync(':memory:')
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations')
for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
}
sqlite.exec('PRAGMA foreign_keys = ON')

const env = {
  DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost',
  MEDIA: { delete: async (_k: string) => {} },
} as any

let ip = 100
async function register(body: unknown) {
  const res = await authRouter.request('http://x/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.0.3.${++ip}` },
    body: JSON.stringify(body),
  }, env)
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
}

const base = {
  role: 'homeowner', full_name: 'Age Gate', password: 'Str0ng!Passw0rd',
  phone: '4015551234', legal_version: '2026-12-14',
}

test('#71 /register: age_18 false is refused even with accept_terms', async () => {
  const r = await register({ ...base, email: 'age71-false@example.com', accept_terms: true, age_18: false })
  assert.equal(r.status, 400)
  assert.equal(r.body.error, 'You must be 18 or older to use WorkinPros.')
  const row = sqlite.prepare('SELECT COUNT(*) AS n FROM users WHERE email=?').get('age71-false@example.com') as any
  assert.equal(row.n, 0)
})

test('#71 /register: no promise at all is refused', async () => {
  const r = await register({ ...base, email: 'age71-none@example.com' })
  assert.equal(r.status, 400)
  const row = sqlite.prepare('SELECT COUNT(*) AS n FROM users WHERE email=?').get('age71-none@example.com') as any
  assert.equal(row.n, 0)
})

test('#71 /register: age_18 alone does not replace the terms acceptance', async () => {
  const r = await register({ ...base, email: 'age71-only@example.com', age_18: true })
  assert.equal(r.status, 400)
  const row = sqlite.prepare('SELECT COUNT(*) AS n FROM users WHERE email=?').get('age71-only@example.com') as any
  assert.equal(row.n, 0)
})
