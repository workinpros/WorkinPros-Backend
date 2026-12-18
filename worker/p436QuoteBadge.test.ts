import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { projectsRouter } from './routes/projects'
import { hashToken } from './auth/session'

async function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, email TEXT, full_name TEXT, avatar_key TEXT, status TEXT, deleted_at TEXT);
    CREATE TABLE sessions (id TEXT, token_hash TEXT PRIMARY KEY, user_id TEXT, expires_at TEXT, created_at TEXT);
    CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT, title TEXT, status TEXT, photo_keys TEXT, questionnaire_json TEXT, ai_summary TEXT, ai_summary_status TEXT);
    CREATE TABLE quotes (id TEXT PRIMARY KEY, project_id TEXT, pro_id TEXT, amount_cents INTEGER, status TEXT, available_dates TEXT, created_at TEXT);
    CREATE TABLE pro_profiles (user_id TEXT PRIMARY KEY, business_name TEXT, avg_rating REAL, rating_count INTEGER, logo_key TEXT, service_area_zip TEXT, years_in_business INTEGER, verified_status TEXT, categories TEXT);
    CREATE TABLE conversations (id TEXT, project_id TEXT, participant_a TEXT, participant_b TEXT);
    CREATE TABLE messages (id TEXT, conversation_id TEXT, created_at TEXT);
    CREATE TABLE bookings (pro_id TEXT, status TEXT);
    INSERT INTO users VALUES ('owner','homeowner','o@example.com','Owner',NULL,'active',NULL);
    INSERT INTO projects VALUES ('p1','owner','Carpet','quoted','[]','{}',NULL,'none');
  `)
  const raw = 'synthetic-' + 'p436'
  sqlite.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(
    's1', await hashToken(raw), 'owner', new Date(Date.now() + 6 * 864e5).toISOString(), new Date().toISOString())
  const queries: string[] = []
  const db = { prepare(sql: string) {
    queries.push(sql)
    const bound = (args: SQLInputValue[]) => ({ sql, args,
      async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes ?? 0) } } },
      async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
      async all() { return { results: sqlite.prepare(sql).all(...args) } } })
    return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
  } }
  return { sqlite, db, queries, raw }
}

function seed(sqlite: DatabaseSync, id: string, status: string, jobs: number, rating: number, reviews: number, amount: number) {
  sqlite.prepare("INSERT INTO users VALUES (?,'pro',?,?,NULL,'active',NULL)").run(id, id + '@example.com', id)
  sqlite.prepare("INSERT INTO pro_profiles VALUES (?,?,?,?,NULL,'02908',5,'approved','[]')").run(id, 'Biz ' + id, rating, reviews)
  sqlite.prepare("INSERT INTO quotes VALUES (?,'p1',?,?,?,'[]','2026-12-16')").run('q-' + id, id, amount, status)
  const b = sqlite.prepare('INSERT INTO bookings VALUES (?,?)')
  for (let i = 0; i < jobs; i++) b.run(id, 'completed')
  b.run(id, 'confirmed')
}

test('p436 every owner-visible quote state carries canonical earned badge in one quote query', async () => {
  const { sqlite, db, queries, raw } = await setup()
  seed(sqlite, 'silver', 'sent', 3, 5, 4, 10000)
  seed(sqlite, 'gold', 'accepted', 10, 4.7, 8, 20000)
  seed(sqlite, 'top', 'declined', 25, 4.8, 20, 30000)
  seed(sqlite, 'short', 'withdrawn', 2, 5, 4, 40000)
  seed(sqlite, 'shortlive', 'sent', 2, 5, 4, 45000)
  seed(sqlite, 'noreviews', 'sent', 30, 0, 0, 50000)
  const res = await projectsRouter.request('/p1', {
    headers: { Authorization: 'Bearer ' + raw },
  }, { DB: db, WORKER_ENV: 'local' } as any, { waitUntil() {}, passThroughOnException() {} } as any)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  const by = new Map<string, any>(body.quotes.map((q: any) => [q.pro_id, q]))
  assert.equal(by.get('silver').pro_badge.level, 'silver')
  assert.equal(by.get('gold').pro_badge.level, 'gold')
  assert.equal(by.get('top').pro_badge.level, 'top_pro')
  // Dec 17: a withdrawn quote never reaches the owner at all.
  assert.equal(by.has('short'), false)
  assert.equal(by.get('shortlive').pro_badge.level, 'none')
  assert.equal(by.get('shortlive').pro_badge.jobs_done, 2)
  assert.equal(by.get('noreviews').pro_badge.level, 'none')
  assert.equal(by.get('noreviews').pro_badge.rating, null)
  assert.equal('pro_jobs_completed' in by.get('silver'), false)
  assert.equal(queries.filter((q) => q.includes('FROM quotes q')).length, 1)
})
