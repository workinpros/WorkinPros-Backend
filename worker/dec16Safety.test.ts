// Dec 16 2026 audit, backend safety (worker A): exact-address access,
// admin permission escalation, and block a user. Synthetic local rows
// only, full migration chain, no network (every center is stored).
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'
import { leadsRouter } from './routes/leads'
import { quotesRouter } from './routes/quotes'
import { junkItRouter } from './routes/junkIt'
import { adminRouter } from './routes/admin'
import { messagesRouter } from './routes/messages'
import { publicFormsRouter } from './routes/publicForms'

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
const get = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).get(...a) as any
const now = new Date().toISOString()
const env = { DB: d1(sqlite), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost' } as any

async function user(id: string, role: string, lat: number | null = null, lng: number | null = null) {
  run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,lat,lng,created_at) VALUES (?,?,?,'x','x',?,?,?,?)",
    id, role, id + '@example.com', id, lat, lng, now)
  run("INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)",
    's-' + id, id, await hashToken('sess-' + id), new Date(Date.now() + 86400_000).toISOString(), now)
}
const auth = (id: string) => ({ headers: { Authorization: 'Bearer ' + 'sess-' + id } })
const json = (id: string, method: string, body?: unknown) => ({
  method,
  headers: { ...auth(id).headers, 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
})

await user('pro1', 'pro', 41.82, -71.41)
await user('owner1', 'homeowner')
await user('owner2', 'homeowner')
run("INSERT INTO pro_profiles (user_id,business_name,categories,service_area_zip,service_radius_mi,visibility) VALUES ('pro1','Pro Co',?,'02903',25,'live')",
  JSON.stringify(['Plumbing', 'Junk removal']))
run("INSERT INTO lead_preferences (pro_id,categories) VALUES ('pro1',?)", JSON.stringify(['Plumbing']))

function project(id: string, owner: string, cat: string, lat: number, budgetMax: number | null = 900000) {
  run(`INSERT INTO projects (id,owner_id,title,description,category,address,lat,lng,photo_keys,status,budget_max_cents,created_at,updated_at)
       VALUES (?,?,?,'Do it',?,?,?,-71.41,'[]','open',?,?,?)`,
    id, owner, id, cat, '123 Secret St, Providence, RI 02903', lat, budgetMax, now, now)
}
project('near', 'owner1', 'Roofing', 41.83, 10000)
project('mid', 'owner1', 'Plumbing', 42.10)
project('far', 'owner1', 'Plumbing', 43.30)
project('near2', 'owner1', 'Plumbing', 41.83)
project('bookedp', 'owner1', 'Plumbing', 41.83)
project('blockp', 'owner1', 'Plumbing', 41.83)

const quote = (id: string) =>
  quotesRouter.request('http://x/projects/' + id + '/quotes', json('pro1', 'POST', { amount_cents: 50000, available_dates: [new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10)] }), env)

test('leads: explicit distance cannot widen the profile radius, quote re-checks access', async () => {
  const feed = await leadsRouter.request('http://x/?distance=10000', auth('pro1'), env)
  assert.equal(feed.status, 200)
  const leads = ((await feed.json()) as any).leads
  assert.ok(!leads.some((l: any) => l.id === 'far'), 'far lead leaked through distance=10000')
  const near = leads.find((l: any) => l.id === 'near')
  assert.equal(near.exact_address_revealed, false)
  assert.equal(near.lat, null) // p370 kept
  assert.ok(!String(near.address).includes('Secret'))

  assert.equal((await leadsRouter.request('http://x/far', auth('pro1'), env)).status, 403)
  assert.equal((await quote('far')).status, 403)
  assert.equal(get("SELECT COUNT(*) n FROM quotes WHERE project_id='far'").n, 0)

  // Budget floor is re-checked at quote time too.
  run("UPDATE lead_preferences SET min_budget_cents=50000 WHERE pro_id='pro1'")
  assert.equal((await quote('near')).status, 403)
  run("UPDATE lead_preferences SET min_budget_cents=NULL WHERE pro_id='pro1'")

  // A stored radius past the editor limit never turns distance off:
  // 10000 clamps to 500, and the far project is inside 500 only if the
  // profile really says so; shrink back and it is out again.
  run("UPDATE pro_profiles SET service_radius_mi=10000 WHERE user_id='pro1'")
  const wide = ((await (await leadsRouter.request('http://x/?distance=10000', auth('pro1'), env)).json()) as any).leads
  assert.ok(wide.every((l: any) => l.distance_mi == null || l.distance_mi <= 500))
  run("UPDATE pro_profiles SET service_radius_mi=25 WHERE user_id='pro1'")
})

test('leads: live quote keeps the address, withdrawn/declined lose it, booked keeps it', async () => {
  // Trade stays a feed filter: the app feed shows every trade in radius,
  // so a Plumbing pro may still quote the Roofing lead in front of them.
  assert.equal((await quote('mid')).status, 201)
  run("UPDATE pro_profiles SET service_radius_mi=10 WHERE user_id='pro1'")
  const kept = await leadsRouter.request('http://x/mid', auth('pro1'), env)
  assert.equal(kept.status, 200, 'live quoted lead lost when radius shrank')
  assert.ok(String(((await kept.json()) as any).lead.address).includes('Secret'))
  run("UPDATE pro_profiles SET service_radius_mi=25 WHERE user_id='pro1'")

  const nearQuote = await quote('near')
  assert.equal(nearQuote.status, 201)
  const nearQuoteId = ((await nearQuote.json()) as any).quote.id
  assert.equal((await quotesRouter.request('http://x/quotes/' + nearQuoteId + '/withdraw',
    json('pro1', 'POST', {}), env)).status, 200)
  const afterWithdraw = ((await (await leadsRouter.request('http://x/near', auth('pro1'), env)).json()) as any).lead
  assert.equal(afterWithdraw.exact_address_revealed, false)
  assert.equal(afterWithdraw.lat, null)

  assert.equal((await quote('near2')).status, 201)
  run("UPDATE quotes SET status='declined' WHERE project_id='near2'")
  const afterDecline = ((await (await leadsRouter.request('http://x/near2', auth('pro1'), env)).json()) as any).lead
  assert.equal(afterDecline.exact_address_revealed, false)
  assert.equal(afterDecline.i_quoted, false)
  const feed = ((await (await leadsRouter.request('http://x/', auth('pro1'), env)).json()) as any).leads
  assert.equal(feed.find((l: any) => l.id === 'near2').i_quoted, false)

  run("INSERT INTO quotes (id,project_id,pro_id,amount_cents,status) VALUES ('q-booked','bookedp','pro1',50000,'accepted')")
  run("INSERT INTO bookings (id,source_type,source_id,project_id,homeowner_id,pro_id,amount_cents,status) VALUES ('bk1','quote','q-booked','bookedp','owner1','pro1',50000,'confirmed')")
  run("UPDATE projects SET status='booked' WHERE id='bookedp'")
  const mine = ((await (await quotesRouter.request('http://x/quotes', auth('pro1'), env)).json()) as any).quotes
  const byProject = new Map(mine.map((q: any) => [q.project_id, q.project_address]))
  assert.equal(byProject.get('near'), null, 'withdrawn quote kept address in /quotes')
  assert.equal(byProject.get('near2'), null, 'declined quote kept address in /quotes')
  assert.ok(String(byProject.get('mid')).includes('Secret'))
  assert.ok(String(byProject.get('bookedp')).includes('Secret'), 'booked job lost its address')
})

test('junk it: saved board radius enforced on feed, detail, bid and interest', async () => {
  run("INSERT INTO junk_it_pro_preferences (user_id,search_zip,radius_mi,sort,lat,lng,updated_at) VALUES ('pro1','02903',25,'nearest',41.82,-71.41,?)", now)
  const junk = (id: string, lat: number) => run(
    `INSERT INTO junk_it_requests (id,owner_id,status,description,photo_keys,address,lat,lng,expires_at)
     VALUES (?,'owner1','active','Sofa','[]','123 Secret St',?,-71.41,?)`,
    id, lat, new Date(Date.now() + 7 * 86400_000).toISOString())
  junk('junk-mid', 42.10)
  junk('junk-far', 43.30)

  const feed = ((await (await junkItRouter.request('http://x/junk-it?distance=10000', auth('pro1'), env)).json()) as any).junk_it
  assert.ok(!feed.some((j: any) => j.id === 'junk-far'))
  assert.equal((await junkItRouter.request('http://x/junk-it/junk-far', auth('pro1'), env)).status, 404)
  assert.equal((await junkItRouter.request('http://x/junk-it/junk-far/bid',
    json('pro1', 'POST', { amount_cents: 10000, availability: 'today' }), env)).status, 403)
  assert.equal((await junkItRouter.request('http://x/junk-it/junk-far/interest',
    json('pro1', 'POST', {}), env)).status, 403)
  assert.equal(get("SELECT COUNT(*) n FROM junk_it_bids WHERE junk_it_id='junk-far'").n, 0)

  assert.equal((await junkItRouter.request('http://x/junk-it/junk-mid/bid',
    json('pro1', 'POST', { amount_cents: 10000, availability: 'today' }), env)).status, 200)
  // Shrinking the board later does not strand a job already bid on.
  run("UPDATE junk_it_pro_preferences SET radius_mi=10 WHERE user_id='pro1'")
  assert.equal((await junkItRouter.request('http://x/junk-it/junk-mid', auth('pro1'), env)).status, 200)
  assert.equal((await junkItRouter.request('http://x/junk-it/junk-mid/bid',
    json('pro1', 'POST', { amount_cents: 9000, availability: 'today' }), env)).status, 200)
  run("UPDATE junk_it_pro_preferences SET radius_mi=25 WHERE user_id='pro1'")
})

test('admin: only the owner or a holder may grant; money/settings keys split', async () => {
  const staff = async (id: string, perms: string[], owner = 0) => {
    await user(id, 'admin')
    run('INSERT INTO admin_permissions (user_id,title,permissions,is_owner) VALUES (?,?,?,?)',
      id, 'Admin', JSON.stringify(perms), owner)
  }
  await staff('boss', [], 1)
  await staff('staff-admins', ['admins'])
  await staff('staff-users', ['admins', 'users'])
  await staff('staff-target', [])
  await staff('staff-money-users', ['users'])
  await staff('staff-settings', ['site_settings'])
  await staff('staff-prices', ['plan_prices'])

  const create = (by: string, email: string, permissions: string[]) => adminRouter.request(
    'http://x/admins', json(by, 'POST', { email, password: 'password-123', full_name: 'New', permissions }), env)
  // The bypass: admins-only minting an all-permission account.
  assert.equal((await create('staff-admins', 'evil@example.com', ['api_keys', 'users', 'admins'])).status, 403)
  assert.equal(get("SELECT COUNT(*) n FROM users WHERE email='evil@example.com'").n, 0)
  assert.equal((await create('staff-admins', 'ok@example.com', ['admins'])).status, 201)
  assert.equal((await create('boss', 'full@example.com', ['api_keys', 'users', 'representatives'])).status, 201)

  const patch = (by: string, permissions: string[], expected: string[]) => adminRouter.request(
    'http://x/admins/staff-target', json(by, 'PATCH', { permissions, expected_permissions: expected }), env)
  assert.equal((await patch('staff-admins', ['users'], [])).status, 403)
  assert.equal((await patch('staff-users', ['users'], [])).status, 200)
  assert.equal((await patch('staff-admins', [], ['users'])).status, 200, 'removing a key is not a grant')

  // Split keys.
  assert.equal((await adminRouter.request('http://x/representatives', auth('staff-money-users'), env)).status, 403)
  assert.equal((await adminRouter.request('http://x/plan-prices', auth('staff-settings'), env)).status, 403)
  assert.equal((await adminRouter.request('http://x/site-settings', auth('staff-settings'), env)).status, 200)
  assert.equal((await adminRouter.request('http://x/site-settings', auth('staff-prices'), env)).status, 403)
  assert.equal((await adminRouter.request('http://x/plan-prices', auth('staff-prices'), env)).status, 200)
  // Owner with an empty key list is never locked out.
  for (const p of ['/site-settings', '/plan-prices', '/representatives', '/admins', '/me']) {
    assert.equal((await adminRouter.request('http://x' + p, auth('boss'), env)).status, 200, 'owner locked out of ' + p)
  }
})

test('blocks: either direction stops contact, history and reports stay, unblock works', async () => {
  // The Junk It bid above already opened the pair thread; reuse it.
  const conv1 = get("SELECT id FROM conversations WHERE participant_a='owner1' AND participant_b='pro1'").id
  run("INSERT INTO messages (id,conversation_id,sender_id,body) VALUES ('m1',?,'pro1','before the block')", conv1)

  assert.equal((await messagesRouter.request('http://x/blocks', json('owner1', 'POST', { user_id: 'owner1' }), env)).status, 400)
  assert.equal((await messagesRouter.request('http://x/blocks', json('owner1', 'POST', { user_id: 'nobody' }), env)).status, 404)
  assert.equal((await messagesRouter.request('http://x/blocks', json('owner1', 'POST', { user_id: 'boss' }), env)).status, 403)

  const blocked = await messagesRouter.request('http://x/blocks', json('owner1', 'POST', { user_id: 'pro1' }), env)
  assert.equal(blocked.status, 200)
  assert.deepEqual(await blocked.json(), { ok: true, blocked: true, user_id: 'pro1' })
  // Idempotent.
  assert.equal((await messagesRouter.request('http://x/blocks', json('owner1', 'POST', { user_id: 'pro1' }), env)).status, 200)
  const list = ((await (await messagesRouter.request('http://x/blocks', auth('owner1'), env)).json()) as any).blocks
  assert.deepEqual(list.map((b: any) => b.user_id), ['pro1'])
  assert.equal(list[0].role, 'pro')
  // The blocked side is never told who blocked them.
  assert.deepEqual(((await (await messagesRouter.request('http://x/blocks', auth('pro1'), env)).json()) as any).blocks, [])

  for (const [by, other] of [['owner1', 'pro1'], ['pro1', 'owner1']] as const) {
    const create = await messagesRouter.request('http://x/conversations', json(by, 'POST', { user_id: other }), env)
    assert.equal(create.status, 403)
    assert.equal(((await create.json()) as any).code, 'blocked')
    const send = await messagesRouter.request('http://x/conversations/' + conv1 + '/messages',
      json(by, 'POST', { body: 'hello?' }), env)
    assert.equal(send.status, 403)
    assert.equal(((await send.json()) as any).code, 'blocked')
    // History stays readable.
    const history = await messagesRouter.request('http://x/conversations/' + conv1 + '/messages', auth(by), env)
    assert.equal(history.status, 200)
    assert.ok(JSON.stringify(await history.json()).includes('before the block'))
  }
  assert.equal(get("SELECT COUNT(*) n FROM messages WHERE conversation_id=?", conv1).n, 1)

  const peer = ((await (await messagesRouter.request('http://x/conversations/' + conv1 + '/peer', auth('pro1'), env)).json()) as any)
  assert.equal(peer.blocked, true)
  assert.equal(peer.user.email, null)
  assert.equal(peer.user.phone, null)

  // New contact doors in this worker's files are closed too.
  const q = await quote('blockp')
  assert.equal(q.status, 403)
  assert.equal(((await q.json()) as any).code, 'blocked')

  // Reports stay allowed.
  assert.equal((await publicFormsRouter.request('http://x/reports',
    json('owner1', 'POST', { target_type: 'user', target_id: 'pro1', reason: 'spam' }), env)).status, 201)

  // Only the blocker can unblock.
  assert.equal((await messagesRouter.request('http://x/blocks/owner1', json('pro1', 'DELETE'), env)).status, 200)
  assert.equal((await messagesRouter.request('http://x/conversations/' + conv1 + '/messages',
    json('pro1', 'POST', { body: 'still?' }), env)).status, 403)
  const unblocked = await messagesRouter.request('http://x/blocks/pro1', json('owner1', 'DELETE'), env)
  assert.deepEqual(await unblocked.json(), { ok: true, blocked: false, user_id: 'pro1' })
  assert.equal((await messagesRouter.request('http://x/conversations/' + conv1 + '/messages',
    json('pro1', 'POST', { body: 'after unblock' }), env)).status, 201)

  // A block with no thread yet stops the thread being created at all.
  await messagesRouter.request('http://x/blocks', json('owner2', 'POST', { user_id: 'pro1' }), env)
  assert.equal((await messagesRouter.request('http://x/conversations',
    json('owner2', 'POST', { user_id: 'pro1' }), env)).status, 403)
  assert.equal(get("SELECT COUNT(*) n FROM conversations WHERE participant_a='owner2' OR participant_b='owner2'").n, 0)
  await messagesRouter.request('http://x/blocks/pro1', json('owner2', 'DELETE'), env)
  assert.equal((await messagesRouter.request('http://x/conversations',
    json('owner2', 'POST', { user_id: 'pro1' }), env)).status, 201)
})
