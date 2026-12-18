// Dec 17 2026 (Gabriel: "Fix it so he can send a new quote"): a pro who
// withdrew a pending quote can send a corrected one. Migration 0108
// swaps the unconditional one-quote-per-pro index for a partial one
// (one NON-withdrawn quote per pro per project), and the homeowner
// quote list stops carrying withdrawn rows. Route-level, synthetic
// local rows only, full migration chain, no network.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { leadsRouter } from './routes/leads'
import { projectsRouter } from './routes/projects'
import { quotesRouter } from './routes/quotes'
import { getConversationPeerCard } from './db/queries'

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
const migrationFiles = readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()
const REQUOTE = '0108_quote_requote_after_withdraw.sql'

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
for (const f of migrationFiles) sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
const get = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).get(...a) as any
const all = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).all(...a) as any[]
const now = new Date().toISOString()
const env = { DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost' } as any
const day = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10)

async function user(id: string, role: string, lat: number | null = null, lng: number | null = null) {
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,lat,lng,created_at) VALUES (?,?,?,'x','x',?,?,?,?)",
    id, role, id + '@example.com', id, lat, lng, now)
  run('INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)',
    's-' + id, id, await hashToken('sess-' + id), new Date(Date.now() + 86400_000).toISOString(), now)
}
const auth = (id: string) => ({ headers: { Authorization: 'Bearer ' + 'sess-' + id } })
const json = (id: string, method: string, body?: unknown) => ({
  method,
  headers: { ...auth(id).headers, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
})

await user('owner', 'homeowner')
for (const pro of ['pro1', 'pro2']) {
  await user(pro, 'pro', 41.82, -71.41)
  run("INSERT INTO pro_profiles (user_id,business_name,categories,service_area_zip,service_radius_mi,visibility) VALUES (?,?,?,'02903',25,'live')",
    pro, pro + ' Co', JSON.stringify(['Plumbing']))
  run('INSERT INTO lead_preferences (pro_id,categories) VALUES (?,?)', pro, JSON.stringify(['Plumbing']))
}
function project(id: string) {
  run(`INSERT INTO projects (id,owner_id,title,description,category,address,lat,lng,photo_keys,status,budget_max_cents,created_at,updated_at)
       VALUES (?,'owner',?,'Do it','Plumbing','123 Secret St, Providence, RI 02903',41.83,-71.41,'[]','open',900000,?,?)`,
    id, id, now, now)
}
for (const id of ['p-main', 'p-solo', 'p-declined', 'p-accepted', 'p-race']) project(id)

const quote = (pro: string, projectId: string, amount: number) =>
  quotesRouter.request('http://x/projects/' + projectId + '/quotes',
    json(pro, 'POST', { amount_cents: amount, message: 'Quote ' + amount, available_dates: [day] }), env)
const withdraw = (pro: string, quoteId: string) =>
  quotesRouter.request('http://x/quotes/' + quoteId + '/withdraw', json(pro, 'POST', {}), env)
async function ownerQuotes(projectId: string) {
  const res = await projectsRouter.request('http://x/' + projectId + '/quotes', auth('owner'), env)
  assert.equal(res.status, 200)
  return ((await res.json()) as any).quotes as any[]
}
async function ownerCount(projectId: string) {
  const res = await projectsRouter.request('http://x/', auth('owner'), env)
  assert.equal(res.status, 200)
  return ((await res.json()) as any).projects.find((p: any) => p.id === projectId).quote_count
}
async function feedLead(pro: string, projectId: string) {
  const res = await leadsRouter.request('http://x/', auth(pro), env)
  assert.equal(res.status, 200)
  return ((await res.json()) as any).leads.find((l: any) => l.id === projectId)
}
async function leadDetail(pro: string, projectId: string) {
  const res = await leadsRouter.request('http://x/' + projectId, auth(pro), env)
  assert.equal(res.status, 200)
  return ((await res.json()) as any).lead
}
async function quotesSent(pro: string, projectId: string) {
  const res = await quotesRouter.request('http://x/quotes', auth(pro), env)
  assert.equal(res.status, 200)
  return ((await res.json()) as any).quotes.filter((q: any) => q.project_id === projectId)
}
const quoteNotifs = (projectId: string) => all(
  "SELECT payload FROM notifications WHERE user_id='owner' AND type='quote_received' ORDER BY created_at, rowid",
).map((r) => JSON.parse(r.payload)).filter((p) => p.project_id === projectId)

test('requote: withdraw hides the quote, the corrected quote is the only one the owner sees', async () => {
  const first = await quote('pro1', 'p-main', 50000)
  assert.equal(first.status, 201)
  const firstId = ((await first.json()) as any).quote.id
  // Another pro on the same project is unaffected by any of this.
  const other = await quote('pro2', 'p-main', 60000)
  assert.equal(other.status, 201)
  const otherId = ((await other.json()) as any).quote.id
  assert.equal((await ownerQuotes('p-main')).length, 2)
  assert.equal(await ownerCount('p-main'), 2)
  assert.equal((await leadDetail('pro1', 'p-main')).i_quoted, true)

  assert.equal((await withdraw('pro1', firstId)).status, 200)
  // The homeowner no longer sees it anywhere; the other quote stays,
  // so the project stays quoted and the lead label counts one pro.
  assert.deepEqual((await ownerQuotes('p-main')).map((q) => q.id), [otherId])
  const detail = await projectsRouter.request('http://x/p-main', auth('owner'), env)
  assert.deepEqual(((await detail.json()) as any).quotes.map((q: any) => q.id), [otherId])
  assert.equal(await ownerCount('p-main'), 1)
  assert.equal(get("SELECT status FROM projects WHERE id='p-main'").status, 'quoted')
  assert.equal((await leadDetail('pro1', 'p-main')).i_quoted, false)
  const feed = await feedLead('pro1', 'p-main')
  assert.equal(feed.i_quoted, false)
  assert.equal(feed.quote_count, 1)

  // The corrected quote: a new row with its own id, one normal
  // new-quote notification naming that row and price.
  const fixed = await quote('pro1', 'p-main', 45000)
  assert.equal(fixed.status, 201, 'corrected quote after withdraw was refused')
  const fixedQuote = ((await fixed.json()) as any).quote
  assert.notEqual(fixedQuote.id, firstId)
  assert.equal(fixedQuote.amount_cents, 45000)
  assert.equal(fixedQuote.status, 'sent')
  const seen = await ownerQuotes('p-main')
  assert.deepEqual(seen.map((q) => [q.id, q.status, q.amount_cents]),
    [[fixedQuote.id, 'sent', 45000], [otherId, 'sent', 60000]])
  assert.equal(await ownerCount('p-main'), 2)
  assert.equal((await leadDetail('pro1', 'p-main')).i_quoted, true)
  assert.equal((await feedLead('pro1', 'p-main')).quote_count, 2)
  const notifs = quoteNotifs('p-main')
  assert.equal(notifs.length, 3) // first, other pro, corrected -- no spam beyond a normal new quote
  assert.equal(notifs[2].quote_id, fixedQuote.id)
  assert.equal(notifs[2].amount_cents, 45000)

  // A second LIVE quote is still refused, and writes nothing.
  assert.equal((await quote('pro1', 'p-main', 44000)).status, 409)
  assert.equal(quoteNotifs('p-main').length, 3)
  assert.equal(get("SELECT COUNT(*) n FROM quotes WHERE project_id='p-main' AND pro_id='pro1'").n, 2)

  // Quotes Sent tells the truth: the withdrawn row and the live one.
  assert.deepEqual(
    (await quotesSent('pro1', 'p-main')).map((q: any) => [q.id, q.status]).sort(),
    [[firstId, 'withdrawn'], [fixedQuote.id, 'sent']].sort())

  // Withdraw again, quote a third time: two withdrawn rows plus one
  // live, and the owner still sees only the live corrected price.
  assert.equal((await withdraw('pro1', fixedQuote.id)).status, 200)
  assert.deepEqual((await ownerQuotes('p-main')).map((q) => q.id), [otherId])
  const third = await quote('pro1', 'p-main', 43000)
  assert.equal(third.status, 201)
  const thirdId = ((await third.json()) as any).quote.id
  assert.deepEqual((await ownerQuotes('p-main')).map((q) => [q.id, q.amount_cents]),
    [[thirdId, 43000], [otherId, 60000]])
  assert.deepEqual((await quotesSent('pro1', 'p-main')).map((q: any) => q.status).sort(),
    ['sent', 'withdrawn', 'withdrawn'])
  assert.equal(quoteNotifs('p-main').length, 4)

  // The chat project card counts the same way: no withdrawn rows.
  const card = await getConversationPeerCard(env.DB,
    { id: 'c1', participant_a: 'owner', participant_b: 'pro1', project_id: 'p-main', booking_id: null },
    'owner')
  assert.ok(card)
  assert.equal(card.project.quote_count, 2)
})

test('requote: withdrawing the only quote reopens the project', async () => {
  const first = await quote('pro1', 'p-solo', 50000)
  assert.equal(first.status, 201)
  const firstId = ((await first.json()) as any).quote.id
  assert.equal(get("SELECT status FROM projects WHERE id='p-solo'").status, 'quoted')
  assert.equal((await withdraw('pro1', firstId)).status, 200)
  // No "Quotes received" over an empty list.
  assert.equal(get("SELECT status FROM projects WHERE id='p-solo'").status, 'open')
  assert.deepEqual(await ownerQuotes('p-solo'), [])
  assert.equal(await ownerCount('p-solo'), 0)
  assert.equal((await feedLead('pro2', 'p-solo')).quote_count, 0)
  assert.equal((await quote('pro1', 'p-solo', 47000)).status, 201)
  assert.equal(get("SELECT status FROM projects WHERE id='p-solo'").status, 'quoted')
})

test('requote: declined and accepted still block a new quote', async () => {
  const declined = await quote('pro1', 'p-declined', 50000)
  assert.equal(declined.status, 201)
  const declinedId = ((await declined.json()) as any).quote.id
  assert.equal((await quotesRouter.request('http://x/quotes/' + declinedId + '/decline',
    json('owner', 'POST', {}), env)).status, 200)
  const again = await quote('pro1', 'p-declined', 40000)
  assert.equal(again.status, 409, 'a declined pro quoted again')
  assert.match(((await again.json()) as any).error, /declined/)
  assert.equal(get("SELECT COUNT(*) n FROM quotes WHERE project_id='p-declined' AND pro_id='pro1'").n, 1)
  // The declined card itself stays visible to the owner, and another
  // pro can still quote the project.
  assert.deepEqual((await ownerQuotes('p-declined')).map((q) => [q.id, q.status]),
    [[declinedId, 'declined']])
  assert.equal((await quote('pro2', 'p-declined', 55000)).status, 201)

  const accepted = await quote('pro1', 'p-accepted', 50000)
  assert.equal(accepted.status, 201)
  const acceptedId = ((await accepted.json()) as any).quote.id
  assert.equal((await quotesRouter.request('http://x/quotes/' + acceptedId + '/accept',
    json('owner', 'POST', {}), env)).status, 200)
  assert.equal((await quote('pro1', 'p-accepted', 40000)).status, 409, 'an accepted pro quoted again')
  assert.equal((await withdraw('pro1', acceptedId)).status, 409)
  assert.equal(get("SELECT COUNT(*) n FROM quotes WHERE project_id='p-accepted'").n, 1)
})

test('requote: two racing live quotes, one wins and the other is a clean 409', async () => {
  const [a, b] = await Promise.all([quote('pro1', 'p-race', 50000), quote('pro1', 'p-race', 51000)])
  assert.deepEqual([a.status, b.status].sort(), [201, 409])
  assert.equal(get("SELECT COUNT(*) n FROM quotes WHERE project_id='p-race'").n, 1)
  assert.equal(quoteNotifs('p-race').length, 1)
})

test('migration 0108: existing shapes keep their rows, only withdrawn stops blocking', () => {
  assert.ok(migrationFiles.includes(REQUOTE), REQUOTE + ' missing')
  const db = new DatabaseSync(':memory:')
  for (const f of migrationFiles.filter((x) => x < REQUOTE)) {
    db.exec(readFileSync(path.join(dir, f), 'utf8'))
  }
  const r = (sql: string, ...a: SQLInputValue[]) => db.prepare(sql).run(...a)
  const g = (sql: string, ...a: SQLInputValue[]) => db.prepare(sql).get(...a) as any
  for (const [id, role] of [['o', 'homeowner'], ['a', 'pro'], ['b', 'pro'], ['c', 'pro'], ['d', 'pro']]) {
    r("INSERT INTO users (id,role,email,password_hash,password_salt,full_name) VALUES (?,?,?,'x','x',?)",
      id, role, id + '@example.com', id)
  }
  r("INSERT INTO projects (id,owner_id,title,status) VALUES ('p','o','P','quoted')")
  // One row per pair, every status the old index allowed.
  for (const [id, pro, status] of [
    ['q-sent', 'a', 'sent'], ['q-declined', 'b', 'declined'],
    ['q-withdrawn', 'c', 'withdrawn'], ['q-accepted', 'd', 'accepted'],
  ]) r('INSERT INTO quotes (id,project_id,pro_id,amount_cents,status) VALUES (?,? ,?,50000,?)', id, 'p', pro, status)
  // The verified bug, before the migration.
  assert.throws(
    () => r("INSERT INTO quotes (id,project_id,pro_id,amount_cents) VALUES ('q-new','p','c',45000)"),
    /UNIQUE/)

  const sql = readFileSync(path.join(dir, REQUOTE), 'utf8')
  db.exec(sql)
  db.exec(sql) // hand-applied twice is a no-op
  assert.equal(g('SELECT COUNT(*) n FROM quotes').n, 4, 'migration deleted or rewrote rows')
  assert.deepEqual(
    (db.prepare('SELECT id, status FROM quotes ORDER BY id').all() as any[]).map((x) => [x.id, x.status]),
    [['q-accepted', 'accepted'], ['q-declined', 'declined'], ['q-sent', 'sent'], ['q-withdrawn', 'withdrawn']])
  assert.equal(g("SELECT COUNT(*) n FROM sqlite_master WHERE type='index' AND name='uq_quotes_project_pro'").n, 0)
  assert.match(g("SELECT sql FROM sqlite_master WHERE type='index' AND name='uq_quotes_project_pro_live'").sql,
    /WHERE status != 'withdrawn'/)

  // Withdrawn no longer blocks; sent, declined and accepted still do,
  // at the index itself, not just in route code.
  r("INSERT INTO quotes (id,project_id,pro_id,amount_cents) VALUES ('q-new','p','c',45000)")
  for (const pro of ['a', 'b', 'c', 'd']) {
    assert.throws(
      () => r('INSERT INTO quotes (id,project_id,pro_id,amount_cents) VALUES (?,? ,?,1)', 'q-dupe-' + pro, 'p', pro),
      /UNIQUE/, 'duplicate live quote allowed for ' + pro)
  }
  // Many withdrawn rows plus one live is the steady state after fixes.
  r("UPDATE quotes SET status='withdrawn' WHERE id='q-new'")
  r("INSERT INTO quotes (id,project_id,pro_id,amount_cents) VALUES ('q-third','p','c',43000)")
  assert.equal(g("SELECT COUNT(*) n FROM quotes WHERE pro_id='c' AND status='withdrawn'").n, 2)
  assert.equal(g("SELECT COUNT(*) n FROM quotes WHERE pro_id='c' AND status != 'withdrawn'").n, 1)
  db.close()
})
