// p385 (Gabriel Dec 15 2026): one distance. Feed, lead open, and
// new-job notifications read the profile service radius only;
// lead_preferences.max_distance_mi / min_rating are stored for old
// clients but never read for matching, and an omitted field on the
// preferences PUT keeps its saved value.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { leadsRouter } from './routes/leads'
import { matchProsForProject } from './services/projectFanout'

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

const sqlite = new DatabaseSync(':memory:')
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
}
const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
const now = new Date().toISOString()
run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,lat,lng,created_at) VALUES ('pro1','pro','pro1@example.com','x','x','Pro One',41.82,-71.41,?)", now)
run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,created_at) VALUES ('owner1','homeowner','o1@example.com','x','x','Owner',?)", now)
// Profile radius 200; stale Lead matching says 10 miles + 5 stars.
run("INSERT INTO pro_profiles (user_id,business_name,categories,service_area_zip,service_radius_mi,visibility) VALUES ('pro1','Pro Co',?,'02903',200,'live')",
  JSON.stringify(['Plumbing']))
run("INSERT INTO lead_preferences (pro_id,categories,max_distance_mi,min_rating) VALUES ('pro1',?,10,5)",
  JSON.stringify(['Plumbing']))
// ~102 miles north of the pro.
run(`INSERT INTO projects (id,owner_id,title,description,category,address,lat,lng,photo_keys,status,created_at,updated_at)
     VALUES ('far','owner1','Leak','Fix it','Plumbing','1 Main St',43.30,-71.41,'[]','open',?,?)`, now, now)
run("INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES ('s1','pro1',?,?,?)",
  await hashToken('p385-session'), new Date(Date.now() + 86400_000).toISOString(), now)
const env = { DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost' } as any
const auth = { headers: { Authorization: 'Bearer p385-session' } }
const project = {
  id: 'far', owner_id: 'owner1', category: 'Plumbing', lat: 43.30, lng: -71.41,
  address: '1 Main St', budget_min_cents: null, budget_max_cents: null,
}

test('p385: profile radius wins over stale lead prefs everywhere', async () => {
  const feed = await leadsRouter.request('http://x/', auth, env)
  assert.equal(feed.status, 200)
  assert.deepEqual(((await feed.json()) as any).leads.map((l: any) => l.id), ['far'])
  const detail = await leadsRouter.request('http://x/far', auth, env)
  assert.equal(detail.status, 200)
  assert.deepEqual((await matchProsForProject(env, project)).map((m) => m.pro_id), ['pro1'])

  // Shrink the profile; a stale 200 in lead prefs must not reopen it.
  run("UPDATE pro_profiles SET service_radius_mi = 10 WHERE user_id = 'pro1'")
  run("UPDATE lead_preferences SET max_distance_mi = 200, min_rating = NULL WHERE pro_id = 'pro1'")
  const feed2 = await leadsRouter.request('http://x/', auth, env)
  assert.deepEqual(((await feed2.json()) as any).leads, [])
  assert.equal((await leadsRouter.request('http://x/far', auth, env)).status, 403)
  assert.deepEqual(await matchProsForProject(env, project), [])
  // Dec 16 audit superseded the old explicit-read escape: ?distance=
  // may only narrow the profile radius, never widen past it (quoting a
  // widened lead revealed the exact address). Full matrix in
  // dec16Safety.test.ts.
  const feed3 = await leadsRouter.request('http://x/?distance=200', auth, env)
  assert.deepEqual(((await feed3.json()) as any).leads, [])
})

test('p385: preferences PUT keeps omitted fields', async () => {
  run("UPDATE lead_preferences SET max_distance_mi = 200, min_rating = 4, min_budget_cents = 5000 WHERE pro_id = 'pro1'")
  const res = await leadsRouter.request('http://x/preferences', {
    method: 'PUT',
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ categories: ['Plumbing'] }),
  }, env)
  assert.equal(res.status, 200)
  const row = sqlite.prepare("SELECT max_distance_mi, min_rating, min_budget_cents FROM lead_preferences WHERE pro_id = 'pro1'").get() as any
  assert.deepEqual({ ...row }, { max_distance_mi: 200, min_rating: 4, min_budget_cents: 5000 })
})
