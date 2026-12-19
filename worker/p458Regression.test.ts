// p458 — regression tests for the 3 clusters that failed the Dec 17
// audit-fix production smoke (314/320; the identical harness passes
// 331/333 on the pre-audit code):
//   1. POST /transactions without a client must succeed (p135 gate OUT
//      of deploy copies) — behavior pinned in p458DeployContract.test.ts,
//      which lives only in deploy copies, because Mac source keeps the
//      held p135 gate on purpose.
//   2. Account deletion: DELETE /auth/me deletes the account and
//      tombstones it (Dec 16 flow). #63 (Dec 18 ruling) supersedes
//      the confirm-only contract this file originally pinned: the
//      call must now also carry the account password — p454's gate
//      broke everything in Dec 17 because no client sent proof, but
//      the app (p479) and the site panel now both send it, so a
//      confirm-only call is refused 'password_required', a wrong
//      password 'wrong_password', and the right password deletes
//      with every Dec 16 assertion below unchanged.
//   3. Buy & Sell template deal create: POST /transactions with
//      side:'buyer' → 201 and the starter checklist is seeded.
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
import { transactionsRouter } from './routes/transactions'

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
const n = (sql: string, ...a: SQLInputValue[]) => Number(get(sql, ...a).n)
const now = new Date().toISOString()
const future = new Date(Date.now() + 90 * 86400_000).toISOString()
const env = {
  DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost',
  MEDIA: { delete: async (_k: string) => {} },
} as any

let ip = 0
async function user(id: string, role: string, email = id + '@example.com', name = id) {
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,created_at) VALUES (?,?,?,'x','x',?,?)",
    id, role, email, name, now)
  run('INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)',
    's-' + id, id, await hashToken('sess-' + id), future, now)
}
const req = (id: string | null, method: string, body?: unknown) => ({
  method,
  headers: {
    ...(id ? { Authorization: 'Bearer sess-' + id } : {}),
    'Content-Type': 'application/json',
    'CF-Connecting-IP': `10.0.1.${++ip}`,
  },
  body: body === undefined ? undefined : JSON.stringify(body),
})

test('p458 deletion: #63 password gate, then Dec 16 tombstone flow intact', async () => {
  await user('p458-vic', 'homeowner', 'p458-vic@example.com', 'Delete Me')
  await user('p458-other', 'homeowner', 'p458-other@example.com', 'Other Party')
  const [a, b] = ['p458-vic', 'p458-other'].sort()
  run('INSERT INTO conversations (id,participant_a,participant_b) VALUES (?,?,?)', 'p458-conv', a, b)
  run('INSERT INTO messages (id,conversation_id,sender_id,body) VALUES (?,?,?,?)',
    'p458-msg', 'p458-conv', 'p458-other', 'shared hello')

  // #63: the victim gets a real password; the gate refuses without it.
  const pw = await hashPassword('pw-458')
  run('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?', pw.hash, pw.salt, 'p458-vic')

  const noPw = await authRouter.request('http://x/me', req('p458-vic', 'DELETE', { confirm: 'DELETE' }), env)
  assert.equal(noPw.status, 403)
  assert.equal(((await noPw.json()) as any).code, 'password_required')
  assert.equal(get('SELECT status FROM users WHERE id=?', 'p458-vic').status, 'active')

  const wrongPw = await authRouter.request('http://x/me', req('p458-vic', 'DELETE', { confirm: 'DELETE', password: 'nope' }), env)
  assert.equal(wrongPw.status, 403)
  assert.equal(((await wrongPw.json()) as any).code, 'wrong_password')
  assert.equal(get('SELECT status FROM users WHERE id=?', 'p458-vic').status, 'active')

  const res = await authRouter.request('http://x/me', req('p458-vic', 'DELETE', { confirm: 'DELETE', password: 'pw-458' }), env)
  assert.equal(res.status, 200)
  assert.equal(((await res.json()) as any).ok, true)

  const row = get('SELECT full_name,email,status FROM users WHERE id=?', 'p458-vic')
  assert.equal(row.full_name, 'Deleted user')
  assert.ok(!String(row.email).includes('p458-vic@example.com'))
  assert.equal(row.status, 'deactivated')
  assert.equal(n('SELECT COUNT(*) n FROM sessions WHERE user_id=?', 'p458-vic'), 0)
  assert.equal(n('SELECT COUNT(*) n FROM messages WHERE id=?', 'p458-msg'), 1)
  assert.equal(get('SELECT status FROM users WHERE id=?', 'p458-other').status, 'active')

  const refused = await authRouter.request('http://x/me', req('p458-vic', 'GET'), env)
  assert.ok(refused.status === 401 || refused.status === 403)
})

test('p458 transactions: template deal create seeds the starter checklist', async () => {
  await user('p458-r', 'realtor', 'p458-r@example.com', 'Realtor One')
  run("INSERT INTO subscriptions (id,user_id,plan,status,current_period_end,source) VALUES ('p458-sub','p458-r','realtor_monthly','active',?,'stripe')", future)
  run("INSERT INTO clients (id,realtor_id,name) VALUES ('p458-client','p458-r','Client One')")

  const res = await transactionsRouter.request('http://x/transactions',
    req('p458-r', 'POST', { title: 'Zzq p458 deal', property_address: '1 Zzq Way', side: 'buyer', client_id: 'p458-client' }), env)
  assert.equal(res.status, 201)
  const tid = ((await res.json()) as any).id
  assert.ok(tid)

  const got = await transactionsRouter.request('http://x/transactions/' + tid, req('p458-r', 'GET'), env)
  assert.equal(got.status, 200)
  const items = ((await got.json()) as any).checklist ?? []
  assert.ok(items.length >= 3, 'starter checklist seeded, got ' + items.length)
})
