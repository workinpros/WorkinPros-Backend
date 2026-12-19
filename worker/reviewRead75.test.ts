// #75: GET /homeowners/:id/reviews — the random-ID door is closed.
// Only the homeowner, an admin, or a Pro with a real work link
// (booking / quote / authored review) may open them; any other
// signed-in account gets a 404. Synthetic rows, full migrations.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { reviewsRouter } from './routes/reviews'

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

function addUser(id: string, role: string) {
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,status,created_at) VALUES (?,?,?, 'h','s',?,'active',?)",
    id, role, id + '@example.com', 'User ' + id, now)
}
async function sessionFor(id: string) {
  run('INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)',
    's-' + id, id, await hashToken('sess-' + id), future, now)
}
async function get(id: string) {
  const res = await reviewsRouter.request('http://x/homeowners/hw75/reviews', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + 'sess-' + id },
  }, env)
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
}

test('#75 homeowner reviews: involved can read, strangers get 404', async () => {
  addUser('hw75', 'homeowner')
  addUser('proA75', 'pro')
  addUser('proQ75', 'pro')
  addUser('proU75', 'pro')
  addUser('realtor75', 'realtor')
  // Booking between proA75 and hw75 + proA75's published review of hw75.
  run("INSERT INTO bookings (id,source_type,source_id,homeowner_id,pro_id,status) VALUES ('bk75','quote','q-src','hw75','proA75','completed')")
  run("INSERT INTO reviews (id,booking_id,author_id,target_id,direction,rating,comment,is_published,published_at) VALUES ('rv75','bk75','proA75','hw75','pro_to_hw',5,'Great customer',1,?)", now)
  // proQ75 only quoted one of hw75's projects — still an involved Pro.
  run("INSERT INTO projects (id,owner_id,title) VALUES ('pj75','hw75','Roof repair')")
  run("INSERT INTO quotes (id,project_id,pro_id,amount_cents) VALUES ('qt75','pj75','proQ75',125000)")
  for (const id of ['hw75', 'proA75', 'proQ75', 'proU75', 'realtor75']) await sessionFor(id)

  const stranger = await get('proU75')
  assert.equal(stranger.status, 404)
  const realtor = await get('realtor75')
  assert.equal(realtor.status, 404)

  const author = await get('proA75')
  assert.equal(author.status, 200)
  assert.equal(author.body.reviews.length, 1)
  assert.equal(author.body.reviews[0].comment, 'Great customer')

  const quoter = await get('proQ75')
  assert.equal(quoter.status, 200)

  const self = await get('hw75')
  assert.equal(self.status, 200)
  assert.equal(self.body.review_count, 1)
})
