// p458 — DEPLOY-COPY ONLY contract test (never added to Mac source).
//
// Mac source keeps the held p135 client-required gate on purpose
// (worker/routes/transactions.ts: "Choose a client for this purchase
// or sale."). Every production deploy copy must have that gate stripped
// back to the optional-client contract the website relies on. The
// Dec 17 audit-fix deploy copy was built from Mac source without the
// strip, the gate went live, and the production smoke failed:
//   - "synthetic transaction without client (p135 out)" 400
//   - "dec17 deal create (template side)" 400
// This file is copied into the deploy copy by p458b_p135_strip.py and
// fails until the strip is applied. Synthetic rows only, no network.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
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
const now = new Date().toISOString()
const future = new Date(Date.now() + 90 * 86400_000).toISOString()
const env = {
  DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost',
  MEDIA: { delete: async (_k: string) => {} },
} as any

let ip = 0
const req = (id: string, method: string, body?: unknown) => ({
  method,
  headers: {
    Authorization: 'Bearer sess-' + id,
    'Content-Type': 'application/json',
    'CF-Connecting-IP': `10.0.2.${++ip}`,
  },
  body: body === undefined ? undefined : JSON.stringify(body),
})

test('p458 deploy contract: transaction WITHOUT a client succeeds (p135 out)', async () => {
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,created_at) VALUES ('p458d-r','realtor','p458d-r@example.com','x','x','Realtor D',?)", now)
  run('INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)',
    's-p458d-r', 'p458d-r', await hashToken('sess-p458d-r'), future, now)
  run("INSERT INTO subscriptions (id,user_id,plan,status,current_period_end,source) VALUES ('p458d-sub','p458d-r','realtor_monthly','active',?,'stripe')", future)

  const res = await transactionsRouter.request('http://x/transactions',
    req('p458d-r', 'POST', { title: 'Zzq p458 no-client', property_address: '' }), env)
  assert.equal(res.status, 201)
  assert.ok(((await res.json()) as any).id)

  const deal = await transactionsRouter.request('http://x/transactions',
    req('p458d-r', 'POST', { title: 'Zzq p458 deal', property_address: '1 Zzq Way', side: 'buyer' }), env)
  assert.equal(deal.status, 201)
  const tid = ((await deal.json()) as any).id
  assert.ok(tid)
  const got = await transactionsRouter.request('http://x/transactions/' + tid, req('p458d-r', 'GET'), env)
  assert.equal(got.status, 200)
  const items = ((await got.json()) as any).checklist ?? []
  assert.ok(items.length >= 3, 'starter checklist seeded, got ' + items.length)
})
