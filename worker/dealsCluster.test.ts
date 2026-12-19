import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-ignore node:sqlite is a Node 22.5+ builtin without bundled types here.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
// @ts-ignore importing the worker entry with its .ts extension (tsx resolves it)
import worker from './index.ts'
import { portalAccessEnded, setDeadlineDone, updateRealtorProfile } from './db/queries'

// Deals cluster: #187 portal window, #189 sticky visibility choice,
// #204 validate-before-write, #206 two-way deadline link, #207
// double-review race, #210 inspection edit/delete.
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

const SCHEMA = `CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, password_hash TEXT, password_salt TEXT, full_name TEXT, phone TEXT, address TEXT, status TEXT DEFAULT 'active', email_verified_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT, deleted_at TEXT, avatar_key TEXT);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE realtor_profiles (user_id TEXT PRIMARY KEY, brokerage TEXT, areas_served TEXT DEFAULT '[]', visibility TEXT DEFAULT 'hidden', visibility_chosen_at TEXT, photo_key TEXT, headline TEXT, bio TEXT, updated_at TEXT);
CREATE TABLE clients (id TEXT PRIMARY KEY, realtor_id TEXT, name TEXT, email TEXT);
CREATE TABLE transactions (id TEXT PRIMARY KEY, realtor_id TEXT, client_id TEXT, listing_id TEXT, property_address TEXT, title TEXT, side TEXT, sale_price_cents INTEGER, status TEXT DEFAULT 'active', status_changed_at TEXT, cover_key TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE portal_tokens (id TEXT PRIMARY KEY, transaction_id TEXT, token_hash TEXT, expires_at TEXT, token_ciphertext TEXT);
CREATE TABLE checklist_items (id TEXT PRIMARY KEY, transaction_id TEXT, label TEXT, kind TEXT, is_complete INTEGER DEFAULT 0, sort INTEGER DEFAULT 0, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE deadlines (id TEXT PRIMARY KEY, transaction_id TEXT, kind TEXT, label TEXT, due_at TEXT, is_done INTEGER DEFAULT 0, reminder_stage INTEGER DEFAULT 0, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE inspection_items (id TEXT PRIMARY KEY, transaction_id TEXT, finding TEXT, severity TEXT, converted_project_id TEXT, status TEXT DEFAULT 'open', created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE TABLE transaction_photos (id TEXT PRIMARY KEY, transaction_id TEXT, key TEXT, sort INTEGER DEFAULT 0);
CREATE TABLE realtor_consult_requests (id TEXT PRIMARY KEY, realtor_id TEXT, homeowner_id TEXT, status TEXT, interest TEXT, listing_id TEXT, homeowner_confirmed_at TEXT, realtor_confirmed_at TEXT, created_at TEXT DEFAULT '2026-01-01T00:00:00.000Z', requested_at TEXT);
CREATE TABLE realtor_reviews (id TEXT PRIMARY KEY, request_id TEXT UNIQUE, realtor_id TEXT, homeowner_id TEXT, rating INTEGER, comment TEXT, created_at TEXT);`

function seedUser(db: DatabaseSync, id: string, role: string, tok: string) {
  db.prepare('INSERT INTO users (id, role, email, full_name, email_verified_at) VALUES (?, ?, ?, ?, ?)').run(id, role, id + '@example.com', 'Name ' + id, '2026-01-01T00:00:00.000Z')
  db.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run('s-' + id, id, hash(tok), '2099-01-01T00:00:00.000Z', '2026-12-19T00:00:00.000Z')
}
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
function call(db: DatabaseSync, method: string, path: string, tok: string, body?: unknown) {
  return worker.fetch(new Request('http://t' + path, {
    method, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { DB: d1(db), WORKER_ENV: 'local' } as any, ctx)
}

// ── #187 ──
test('#187: the portal window math matches the public door', () => {
  const old = new Date(Date.now() - 40 * 86400_000).toISOString()
  const recent = new Date(Date.now() - 10 * 86400_000).toISOString()
  assert.equal(portalAccessEnded({ status: 'active', status_changed_at: old }), false)
  assert.equal(portalAccessEnded({ status: 'closed', status_changed_at: old }), true)
  assert.equal(portalAccessEnded({ status: 'cancelled', status_changed_at: recent }), false)
})

test('#187: no new link for a long-ended deal; preview stops claiming one', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedUser(db, 'realtor-187', 'realtor', 'tok-187')
  const old = new Date(Date.now() - 40 * 86400_000).toISOString()
  db.prepare("INSERT INTO transactions (id, realtor_id, property_address, status, status_changed_at) VALUES ('tx-187', 'realtor-187', '1 Old St', 'closed', ?)").run(old)
  db.prepare("INSERT INTO portal_tokens (id, transaction_id, token_hash, expires_at) VALUES ('pt-187', 'tx-187', 'h', '2099-01-01T00:00:00.000Z')").run()
  const mint = await call(db, 'POST', '/api/transactions/tx-187/portal-link', 'tok-187', {})
  assert.equal(mint.status, 409)
  const preview = await call(db, 'GET', '/api/transactions/tx-187/portal-preview', 'tok-187')
  assert.equal(preview.status, 200)
  assert.equal(((await preview.json()) as any).has_active_link, false)
})

// ── #189 ──
test('#189: an explicit Hidden choice survives the completing save', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedUser(db, 'realtor-189', 'realtor', 'tok-189')
  db.prepare("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility, visibility_chosen_at) VALUES ('realtor-189', '', '[]', 'hidden', '2026-12-01T00:00:00.000Z')").run()
  const wrap = d1(db)
  await updateRealtorProfile(wrap, 'realtor-189', { brokerage: 'Bay Realty', areas_served: ['Providence, RI'] })
  const row = db.prepare('SELECT visibility FROM realtor_profiles WHERE user_id = ?').get('realtor-189') as any
  assert.equal(row.visibility, 'hidden')
})

test('#189: without an explicit choice, completion still goes live', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedUser(db, 'realtor-189b', 'realtor', 'tok-189b')
  db.prepare("INSERT INTO realtor_profiles (user_id, brokerage, areas_served, visibility) VALUES ('realtor-189b', '', '[]', 'hidden')").run()
  const wrap = d1(db)
  await updateRealtorProfile(wrap, 'realtor-189b', { brokerage: 'Bay Realty', areas_served: ['Providence, RI'] })
  const row = db.prepare('SELECT visibility FROM realtor_profiles WHERE user_id = ?').get('realtor-189b') as any
  assert.equal(row.visibility, 'live')
})

// ── #204 ──
test('#204: a bad status refuses the whole save, details untouched', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedUser(db, 'realtor-204', 'realtor', 'tok-204')
  db.prepare("INSERT INTO transactions (id, realtor_id, property_address, status) VALUES ('tx-204', 'realtor-204', '9 Elm St', 'active')").run()
  const res = await call(db, 'PATCH', '/api/transactions/tx-204', 'tok-204', { property_address: '10 New St', status: 'bogus' })
  assert.equal(res.status, 400)
  const row = db.prepare('SELECT property_address FROM transactions WHERE id = ?').get('tx-204') as any
  assert.equal(row.property_address, '9 Elm St')
  const ok = await call(db, 'PATCH', '/api/transactions/tx-204', 'tok-204', { property_address: '10 New St', status: 'closed' })
  assert.equal(ok.status, 200)
  const row2 = db.prepare('SELECT property_address, status FROM transactions WHERE id = ?').get('tx-204') as any
  assert.equal(row2.property_address, '10 New St')
  assert.equal(row2.status, 'closed')
})

// ── #206 ──
test('#206: un-marking a deadline reopens its linked checklist steps', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedUser(db, 'realtor-206', 'realtor', 'tok-206')
  db.prepare("INSERT INTO transactions (id, realtor_id, property_address, status) VALUES ('tx-206', 'realtor-206', '3 Pine St', 'active')").run()
  db.prepare("INSERT INTO deadlines (id, transaction_id, kind, due_at) VALUES ('dl-206', 'tx-206', 'inspection', '2027-01-01')").run()
  db.prepare("INSERT INTO checklist_items (id, transaction_id, label, kind) VALUES ('ci-206', 'tx-206', 'Book inspection', 'inspection')").run()
  const wrap = d1(db)
  await setDeadlineDone(wrap, 'dl-206', true, 'realtor-206')
  let item = db.prepare('SELECT is_complete FROM checklist_items WHERE id = ?').get('ci-206') as any
  assert.equal(item.is_complete, 1)
  await setDeadlineDone(wrap, 'dl-206', false, 'realtor-206')
  item = db.prepare('SELECT is_complete FROM checklist_items WHERE id = ?').get('ci-206') as any
  assert.equal(item.is_complete, 0)
})

// ── #207 ──
test('#207: two review submits land one review and no 500', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedUser(db, 'realtor-207', 'realtor', 'tok-207r')
  seedUser(db, 'home-207', 'homeowner', 'tok-207h')
  db.prepare("INSERT INTO realtor_consult_requests (id, realtor_id, homeowner_id, status, homeowner_confirmed_at, realtor_confirmed_at) VALUES ('req-207', 'realtor-207', 'home-207', 'accepted', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')").run()
  const submit = () => call(db, 'POST', '/api/realtor-requests/req-207/review', 'tok-207h', { rating: 5, comment: 'Great' })
  const [r1, r2] = await Promise.all([submit(), submit()])
  const statuses = [r1.status, r2.status].sort()
  assert.deepEqual(statuses, [201, 409])
  const n = db.prepare('SELECT COUNT(*) AS n FROM realtor_reviews').get() as any
  assert.equal(n.n, 1)
})

// ── #210 ──
test('#210: inspection findings can be edited, marked fixed, and deleted', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  seedUser(db, 'realtor-210', 'realtor', 'tok-210')
  db.prepare("INSERT INTO transactions (id, realtor_id, property_address, status) VALUES ('tx-210', 'realtor-210', '7 Oak St', 'active')").run()
  db.prepare("INSERT INTO inspection_items (id, transaction_id, finding, severity) VALUES ('ii-210', 'tx-210', 'Cracked tile', 'minor')").run()
  const edit = await call(db, 'PATCH', '/api/transactions/tx-210/inspection-items/ii-210', 'tok-210', { finding: 'Cracked tiles in bath', status: 'resolved' })
  assert.equal(edit.status, 200)
  const row = db.prepare('SELECT finding, status FROM inspection_items WHERE id = ?').get('ii-210') as any
  assert.equal(row.finding, 'Cracked tiles in bath')
  assert.equal(row.status, 'resolved')
  const del = await call(db, 'DELETE', '/api/transactions/tx-210/inspection-items/ii-210', 'tok-210')
  assert.equal(del.status, 200)
  const gone = db.prepare('SELECT COUNT(*) AS n FROM inspection_items').get() as any
  assert.equal(gone.n, 0)
})
