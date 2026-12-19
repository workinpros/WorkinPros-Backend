// #63: account deletion re-auth gate (Gabriel's Dec 18 ruling).
//   password account + no password field -> 403 'password_required'
//   password account + wrong password    -> 403 'wrong_password'
//   password account + right password    -> deletes (Dec 16 flow)
//   social-only account (Google/Apple — stored hash is a random
//     token) -> 403 'code_required' until an emailed credentials
//     code rides along; wrong code -> 403 'invalid_code'; right
//     code -> deletes.
// A confirm-only call is refused and deletes nothing — the p458
// strand-everyone failure cannot recur because the app (p479) and
// the site panel both send the proof now.
// Synthetic rows only, full migration chain, no network.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { hashPassword } from './auth/password'
import { authRouter } from './routes/auth'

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
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
}
sqlite.exec('PRAGMA foreign_keys = ON')
const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
const get = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).get(...a) as any
const now = new Date().toISOString()
const future = new Date(Date.now() + 90 * 86400_000).toISOString()
const env = {
  DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost',
  MEDIA: { delete: async (_k: string) => {} },
} as any

let ip = 0
const req = (id: string | null, method: string, body?: unknown) => ({
  method,
  headers: {
    ...(id ? { Authorization: 'Bearer sess-' + id } : {}),
    'Content-Type': 'application/json',
    'CF-Connecting-IP': `10.0.2.${++ip}`,
  },
  body: body === undefined ? undefined : JSON.stringify(body),
})

async function sessionFor(id: string) {
  run('INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)',
    's-' + id, id, await hashToken('sess-' + id), future, now)
}

test('#63 password account: gate refuses, then the right password deletes', async () => {
  const pw = await hashPassword('correct horse')
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,created_at) VALUES ('g63-pw','homeowner','g63-pw@example.com',?,?,?,?)",
    pw.hash, pw.salt, 'Pw User', now)
  await sessionFor('g63-pw')

  const noPw = await authRouter.request('http://x/me', req('g63-pw', 'DELETE', { confirm: 'DELETE' }), env)
  assert.equal(noPw.status, 403)
  assert.equal(((await noPw.json()) as any).code, 'password_required')

  const wrong = await authRouter.request('http://x/me', req('g63-pw', 'DELETE', { confirm: 'DELETE', password: 'nope' }), env)
  assert.equal(wrong.status, 403)
  assert.equal(((await wrong.json()) as any).code, 'wrong_password')
  assert.equal(get('SELECT status FROM users WHERE id=?', 'g63-pw').status, 'active')

  const ok = await authRouter.request('http://x/me', req('g63-pw', 'DELETE', { confirm: 'DELETE', password: 'correct horse' }), env)
  assert.equal(ok.status, 200)
  assert.equal(get('SELECT status FROM users WHERE id=?', 'g63-pw').status, 'deactivated')
})

test('#63 social-only account: code_required, invalid code refused, emailed code deletes', async () => {
  // Social signups store a hash of a random token: a password exists
  // on paper but nobody knows it, so the password path must NOT be
  // offered — the emailed credentials code is the proof.
  const rnd = await hashPassword('a-random-token-nobody-knows')
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,auth_provider,created_at) VALUES ('g63-soc','homeowner','g63-soc@example.com',?,?,?,'google',?)",
    rnd.hash, rnd.salt, 'Social User', now)
  await sessionFor('g63-soc')

  const noCode = await authRouter.request('http://x/me', req('g63-soc', 'DELETE', { confirm: 'DELETE' }), env)
  assert.equal(noCode.status, 403)
  assert.equal(((await noCode.json()) as any).code, 'code_required')

  // Even a typed password does not open the password path here.
  const withPw = await authRouter.request('http://x/me', req('g63-soc', 'DELETE', { confirm: 'DELETE', password: 'whatever' }), env)
  assert.equal(withPw.status, 403)
  assert.equal(((await withPw.json()) as any).code, 'code_required')

  const wrongCode = await authRouter.request('http://x/me', req('g63-soc', 'DELETE', { confirm: 'DELETE', code: '000000' }), env)
  assert.equal(wrongCode.status, 403)
  assert.equal(((await wrongCode.json()) as any).code, 'invalid_code')
  assert.equal(get('SELECT status FROM users WHERE id=?', 'g63-soc').status, 'active')

  // The row POST /auth/credentials/send-code would have created.
  run('INSERT INTO twofa_codes (id,user_id,code_hash,token_hash,purpose,expires_at,attempts) VALUES (?,?,?,?,?,?,0)',
    'g63-code', 'g63-soc', await hashToken('654321'), null, 'credentials', future)
  const ok = await authRouter.request('http://x/me', req('g63-soc', 'DELETE', { confirm: 'DELETE', code: '654321' }), env)
  assert.equal(ok.status, 200)
  assert.equal(get('SELECT status FROM users WHERE id=?', 'g63-soc').status, 'deactivated')
  // The code cannot be reused: the gate consumed it, and the deletion
  // itself wipes the account's remaining 2FA rows.
  const codeRow = get('SELECT used_at FROM twofa_codes WHERE id=?', 'g63-code')
  assert.ok(!codeRow || codeRow.used_at)
})
