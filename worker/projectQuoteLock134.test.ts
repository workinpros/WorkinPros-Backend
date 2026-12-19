import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-ignore node:sqlite is a Node 22.5+ builtin without bundled types here.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
// @ts-ignore importing the worker entry with its .ts extension (tsx resolves it)
import worker from './index.ts'

// #134 (backend half): PATCH /projects/:id is the hidden edit door. Once
// a live quote exists, category/budget/address are locked (409); title
// and other soft fields stay editable; quote-free projects edit freely.
const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, password_hash TEXT, password_salt TEXT, full_name TEXT, status TEXT DEFAULT 'active', email_verified_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT, deleted_at TEXT, address TEXT, avatar_key TEXT);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, description TEXT, category TEXT, budget_min_cents INTEGER, budget_max_cents INTEGER, timeline TEXT, address TEXT, lat REAL, lng REAL, photo_keys TEXT DEFAULT '[]', status TEXT DEFAULT 'open', created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', questionnaire TEXT);
CREATE TABLE quotes (id TEXT PRIMARY KEY, project_id TEXT, pro_id TEXT, status TEXT DEFAULT 'sent', amount_cents INTEGER, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT, avg_rating REAL DEFAULT 0, rating_count INTEGER DEFAULT 0, logo_key TEXT, service_area_zip TEXT, years_in_business INTEGER, verified_status TEXT, categories TEXT);
CREATE TABLE bookings (id TEXT PRIMARY KEY, pro_id TEXT, status TEXT);
CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT, participant_a TEXT, participant_b TEXT);
CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, created_at TEXT);`)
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
db.prepare('INSERT INTO users (id, role, email, full_name, email_verified_at) VALUES (?, ?, ?, ?, ?)').run('owner-134', 'homeowner', 'owner134@example.com', 'Owner 134', '2026-01-01T00:00:00.000Z')
db.prepare('INSERT INTO users (id, role, email, full_name, email_verified_at) VALUES (?, ?, ?, ?, ?)').run('pro-134', 'pro', 'pro134@example.com', 'Pro 134', '2026-01-01T00:00:00.000Z')
db.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run('s-owner-134', 'owner-134', hash('tok-owner-134'), '2099-01-01T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
db.prepare("INSERT INTO projects (id, owner_id, title, description, category, budget_min_cents, budget_max_cents, address, status) VALUES ('p-quoted', 'owner-134', 'Fix my sink', 'It leaks', 'Plumbing', 10000, 30000, '12 Main St, Providence, RI 02908', 'quoted')").run()
db.prepare("INSERT INTO projects (id, owner_id, title, description, category, budget_min_cents, budget_max_cents, address, status) VALUES ('p-fresh', 'owner-134', 'Paint a room', 'One room', 'Painting', 5000, 9000, '12 Main St, Providence, RI 02908', 'open')").run()
db.prepare("INSERT INTO quotes (id, project_id, pro_id, status, amount_cents) VALUES ('q-134', 'p-quoted', 'pro-134', 'sent', 20000)").run()

const env = { DB: d1(db), WORKER_ENV: 'local' } as any
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const patch = (id: string, body: unknown) =>
  worker.fetch(new Request('http://t/api/projects/' + id, { method: 'PATCH', headers: { authorization: 'Bearer tok-owner-134', 'content-type': 'application/json' }, body: JSON.stringify(body) }), env, ctx)

test('#134: a soft edit (title) still works on a quoted project', async () => {
  const res = await patch('p-quoted', { title: 'Fix my kitchen sink' })
  assert.equal(res.status, 200)
})

test('#134: changing the category under a live quote is refused', async () => {
  const res = await patch('p-quoted', { category: 'Roofing' })
  assert.equal(res.status, 409)
})

test('#134: changing the budget under a live quote is refused', async () => {
  const res = await patch('p-quoted', { budget_max_cents: 99000 })
  assert.equal(res.status, 409)
})

test('#134: resending the SAME category is a no-op, not a lockout', async () => {
  const res = await patch('p-quoted', { category: 'Plumbing', title: 'Fix my kitchen sink please' })
  assert.equal(res.status, 200)
})

test('#134: a quote-free project still edits its category freely', async () => {
  const res = await patch('p-fresh', { category: 'Carpentry' })
  assert.equal(res.status, 200)
  const row = db.prepare('SELECT category FROM projects WHERE id = ?').get('p-fresh') as any
  assert.equal(row.category, 'Carpentry')
})
