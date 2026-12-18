import assert from 'node:assert/strict'
import test from 'node:test'
import { insightsRouter } from './routes/insights'
import { leadsRouter } from './routes/leads'
import { representativeRouter } from './routes/representative'
// p371 backend speed: independent D1 reads run together (Insights, Leads,
// Affiliate). Real migrations in a sqlite D1 shim with query counting,
// concurrency tracking, and an optional per-query delay, seeded with 120
// open leads, 70 days of insights history, and 25 affiliate referrals.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { hashToken } from './auth/session'

export interface DbStats { queries: number; inFlight: number; maxConcurrent: number; delayMs: number }

function sqliteArgs(sql: string, args: SQLInputValue[]): SQLInputValue[] {
  const marks = sql.match(/\?/g) ?? []
  const nums = [...sql.matchAll(/\?(\d+)/g)].map((m) => m[1])
  if (marks.length === nums.length && nums.length > 0 && new Set(nums).size === 1 && args.length === 1) {
    return [{ [nums[0]]: args[0] } as unknown as SQLInputValue]
  }
  return args
}

export function d1Shim(sqlite: DatabaseSync, stats: DbStats) {
  const gate = async <T>(fn: () => T): Promise<T> => {
    stats.queries++; stats.inFlight++
    stats.maxConcurrent = Math.max(stats.maxConcurrent, stats.inFlight)
    try {
      if (stats.delayMs) await new Promise((r) => setTimeout(r, stats.delayMs))
      return fn()
    } finally { stats.inFlight-- }
  }
  return {
    prepare(sql: string) {
      const boundStmt = (bound: SQLInputValue[]) => ({
        sql, args: bound,
        run: () => gate(() => ({ meta: { changes: Number(sqlite.prepare(sql).run(...bound).changes ?? 0) } })),
        first: <T>() => gate(() => (sqlite.prepare(sql).get(...bound) as T | undefined) ?? null),
        all: () => gate(() => ({ results: sqlite.prepare(sql).all(...bound) })),
      })
      return { ...boundStmt([]), bind: (...args: SQLInputValue[]) => boundStmt(sqliteArgs(sql, args)) }
    },
    batch: (stmts: { sql: string; args: SQLInputValue[] }[]) => gate(() =>
      stmts.map((s) => ({ meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes ?? 0) } }))),
  }
}

const DAY = 86400_000
export const todayUtc = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d.getTime() }
export const iso = (daysAgo: number, extraMs = 0) => new Date(todayUtc() - daysAgo * DAY + 12 * 3600_000 + extraMs).toISOString()
export const day = (daysAgo: number) => iso(daysAgo).slice(0, 10)

export async function seededDb() {
  const sqlite = new DatabaseSync(':memory:')
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
  }
  const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
  const user = (id: string, role: string, name: string, lat: number | null = null, lng: number | null = null) =>
    run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,lat,lng,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      id, role, id + '@example.com', 'x', 'x', name, lat, lng, iso(200))
  user('pro1', 'pro', 'Pro One', 41.82, -71.41)
  user('realtor1', 'realtor', 'Realtor One', 41.82, -71.41)
  run("INSERT INTO pro_profiles (user_id,business_name,categories,service_area_zip,service_radius_mi,avg_rating,rating_count) VALUES ('pro1','Pro Co',?, '02903',50,4.7,23)",
    JSON.stringify(['Plumbing']))
  run("INSERT INTO lead_preferences (pro_id,categories,max_distance_mi) VALUES ('pro1',?,50)", JSON.stringify(['Plumbing']))
  // 120 open leads from 120 owners (2 realtor owners), inside radius, >80 so
  // the chunked batch helpers take 2 chunks each.
  for (let i = 0; i < 120; i++) {
    const oid = 'owner' + i
    user(oid, i < 2 ? 'realtor' : 'homeowner', 'Owner ' + i)
    run(`INSERT INTO projects (id,owner_id,title,description,category,budget_min_cents,budget_max_cents,address,lat,lng,photo_keys,status,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',?,?)`,
      'proj' + i, oid, 'Plumbing job ' + i, 'Fix a leak ' + i, 'Plumbing', 10000, 50000 + i,
      i + ' Main St, Providence, RI', 41.82 + i * 0.001, -71.41 + i * 0.0005, '[]', iso(i % 20, i * 1000), iso(i % 20, i * 1000))
    if (i % 3 === 0) run("INSERT INTO quotes (id,project_id,pro_id,amount_cents,status,created_at) VALUES (?,?,?,?,'sent',?)",
      'qother' + i, 'proj' + i, 'realtor1', 20000, iso(2, i * 1000))
    if (i % 10 === 0) run("INSERT INTO saved_leads (pro_id,project_id,note,created_at) VALUES ('pro1',?,?,?)",
      'proj' + i, 'note ' + i, iso(1, i * 1000))
  }
  // pro1 quoted proj5 (exact location reveal path) + saved-by-realtor preference
  run("INSERT INTO quotes (id,project_id,pro_id,amount_cents,status,created_at) VALUES ('qmine','proj5','pro1',30000,'sent',?)", iso(1))
  run("INSERT INTO saved_pros (homeowner_id,pro_id,created_at) VALUES ('owner0','pro1',?)", iso(3))
  for (let i = 1; i < 15; i++) run("INSERT INTO saved_pros (homeowner_id,pro_id,created_at) VALUES (?,'pro1',?)", 'owner' + i, iso(i % 2 ? 5 : 40, i * 1000))
  for (let i = 0; i < 8; i++) run("INSERT INTO saved_realtors (homeowner_id,realtor_id,created_at) VALUES (?,'realtor1',?)", 'owner' + (20 + i), iso(i % 2 ? 4 : 45, i * 1000))
  // Insights history, current + previous 30d windows
  for (let d = 0; d < 70; d++) {
    run("INSERT INTO profile_view_days (profile_user_id,day,views) VALUES ('pro1',?,?)", day(d), (d % 7) + 1)
    run("INSERT INTO profile_view_days (profile_user_id,day,views) VALUES ('realtor1',?,?)", day(d), (d % 5) + 1)
    run("INSERT INTO phone_tap_days (profile_user_id,day,taps) VALUES ('pro1',?,?)", day(d), d % 3)
    run("INSERT INTO phone_tap_days (profile_user_id,day,taps) VALUES ('realtor1',?,?)", day(d), d % 2)
    run("INSERT INTO portal_view_days (realtor_id,day,views) VALUES ('realtor1',?,?)", day(d), d % 4)
  }
  run("INSERT INTO profile_save_events (id,saver_id,profile_user_id,created_at) SELECT 'p:'||homeowner_id, homeowner_id, pro_id, created_at FROM saved_pros")
  run("INSERT INTO profile_save_events (id,saver_id,profile_user_id,created_at) SELECT 'r:'||homeowner_id, homeowner_id, realtor_id, created_at FROM saved_realtors")
  run("INSERT INTO realtor_listings (id,realtor_id,title) VALUES ('listing1','realtor1','Listing One')")
  for (let i = 0; i < 30; i++) {
    const when = i < 18 ? iso(i % 25, i * 2000) : iso(35 + (i % 20), i * 2000)
    run("INSERT INTO project_fanout (project_id,pro_id,notified_at) VALUES (?,'pro1',?)", 'proj' + i, when)
    run("INSERT INTO junk_it_fanout (request_id,pro_id,notified_at) VALUES (?,'pro1',?)", 'junk' + i, when)
    run("INSERT INTO quotes (id,project_id,pro_id,amount_cents,status,created_at) VALUES (?,?, 'pro1',25000,?,?)",
      'qh' + i, 'proj' + (i + 30), i % 3 === 0 ? 'accepted' : 'sent', when)
    run("INSERT INTO bookings (id,source_type,source_id,project_id,homeowner_id,pro_id,status,completed_at,created_at,updated_at) VALUES (?,'quote',?,?,?,?,?,?,?,?)",
      'bk' + i, 'proj' + i, 'proj' + i, 'owner' + i, 'pro1', i % 4 === 0 ? 'completed' : i % 7 === 0 ? 'cancelled' : 'confirmed',
      i % 4 === 0 ? when : null, when, when)
    run("INSERT INTO conversations (id,participant_a,participant_b,created_at) VALUES (?,?,?,?)",
      'conv' + i, i % 2 ? 'pro1' : 'owner' + i, i % 2 ? 'owner' + i : 'pro1', when)
    run("INSERT INTO messages (id,conversation_id,sender_id,body,created_at) VALUES (?,?,?,'hi',?)", 'm-in' + i, 'conv' + i, 'owner' + i, when)
    if (i % 3 !== 0) run("INSERT INTO messages (id,conversation_id,sender_id,body,created_at) VALUES (?,?, 'pro1','yo',?)",
      'm-out' + i, 'conv' + i, new Date(Date.parse(when) + 3600_000).toISOString())
    run("INSERT INTO reviews (id,booking_id,author_id,target_id,direction,rating,is_published,created_at,published_at) VALUES (?,?,?,'pro1','hw_to_pro',5,1,?,?)",
      'rev' + i, 'bk' + i, 'owner' + i, when, when)
    run("INSERT INTO realtor_consult_requests (id,realtor_id,homeowner_id,requested_at,status,created_at,updated_at,listing_id) VALUES (?,'realtor1',?,?,'pending',?,?,?)",
      'rc' + i, 'owner' + i, when, when, when, i % 2 ? 'listing1' : null)
    run("INSERT INTO realtor_leads (id,realtor_id,name,contact,intent,created_at) VALUES (?,'realtor1',?, 'x@example.com','buying',?)", 'rl' + i, 'Lead ' + i, when)
    run("INSERT INTO conversations (id,participant_a,participant_b,created_at) VALUES (?,'realtor1',?,?)", 'rconv' + i, 'owner' + i, when)
  }
  // Affiliate: pro1 portal, referrals + commissions (none due for release)
  run("INSERT INTO representatives (user_id,referral_code,status,stripe_connect_account_id,stripe_connect_onboarded_at,bank_account_last4) VALUES ('pro1','REP371','active','acct_x',?,'4242')", iso(90))
  for (let i = 0; i < 25; i++) {
    const uid = 'ref' + i
    user(uid, i % 2 ? 'pro' : 'homeowner', 'Ref ' + i)
    run("INSERT INTO representative_referrals (id,representative_id,referred_user_id,referral_code,referred_role,created_at) VALUES (?,'pro1',?,'REP371',?,?)",
      'rr' + i, uid, i % 2 ? 'pro' : 'homeowner', iso(10 + i, i * 1000))
    if (i % 2) run("INSERT INTO subscriptions (id,user_id,plan,status,source) VALUES (?,?, 'pro_monthly',?,'stripe')",
      'sub' + i, uid, i % 4 === 1 ? 'active' : 'canceled')
    run(`INSERT INTO representative_commissions (id,representative_id,service_provider_id,stripe_invoice_id,amount_cents,platform_amount_cents,status,created_at,paid_at,release_at)
         VALUES (?,'pro1',?,?,300,999,?,?,?,?)`,
      'com' + i, uid, 'in_' + i, i % 3 === 0 ? 'paid' : i % 3 === 1 ? 'available' : 'pending',
      iso(20 + i, i * 1000), i % 3 === 0 ? iso(0, i * 1000) : null, i % 3 === 2 ? iso(-10) : null)
  }
  run("INSERT INTO representative_payouts (id,representative_id,amount_cents,commission_count,status,period_key,created_at) VALUES ('pay1','pro1',1500,5,'processing','2026-12',?)", iso(1))
  // Sessions (Bearer), fresh so no sliding-renewal write fires
  for (const [uid, raw] of [['pro1', 'p371-pro-session'], ['realtor1', 'p371-realtor-session']] as const) {
    run("INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)",
      'sess-' + uid, uid, await hashToken(raw), new Date(Date.now() + 6 * DAY).toISOString(), new Date().toISOString())
  }
  const stats: DbStats = { queries: 0, inFlight: 0, maxConcurrent: 0, delayMs: 0 }
  const env = { DB: d1Shim(sqlite, stats), WORKER_ENV: 'local', PUBLIC_ORIGIN: 'http://localhost' } as any
  return { sqlite, stats, env }
}

export const auth = (who: 'pro' | 'realtor') => ({ headers: { Authorization: 'Bearer ' + 'p371-' + who + '-session' } })
export function resetStats(s: DbStats, delayMs: number) { s.queries = 0; s.inFlight = 0; s.maxConcurrent = 0; s.delayMs = delayMs }

// ---- p371 behavior + concurrency guards -----------------------------------
// A small per-query delay makes overlap observable: serial code can never
// exceed 1 in flight, the parallel code must. Values are pinned from the
// seed above (identical payload hashes before/after p371 were also checked
// at patch time); query counts pin that no read was dropped or added.
const { stats, env } = await seededDb()

async function call(fn: () => Promise<Response> | Response) {
  resetStats(stats, 5)
  const res = await fn()
  const body = await res.json() as any
  return { res, body, queries: stats.queries, maxConcurrent: stats.maxConcurrent }
}

test('p371 insights pro: same numbers, reads overlap', async () => {
  const { res, body, queries, maxConcurrent } = await call(() =>
    insightsRouter.request('http://x/me/insights?period=30', auth('pro'), env))
  assert.equal(res.status, 200)
  assert.equal(queries, 28)
  assert.ok(maxConcurrent >= 10, 'maxConcurrent ' + maxConcurrent)
  assert.deepEqual(body.cards.map((c: any) => [c.key, c.value, c.prev_value, c.change_pct]),
    [['views', 115, 119, -3], ['leads', 36, 24, 50], ['quotes_sent', 19, 12, 58], ['jobs_won', 16, 11, 45]])
  assert.deepEqual(body.rows.map((c: any) => [c.key, c.value, c.prev_value]),
    [['jobs_completed', 5, 3], ['saves', 8, 7], ['messages', 18, 12], ['phone_taps', 30, 30],
     ['reviews_new', 18, 12], ['rating_avg', 4.7, null], ['response_rate', 67, null], ['quote_success', 32, 33]])
  assert.equal(body.views_tracking_since, day(69))
  assert.equal(body.series.points.length, 30)
})

test('p371 insights realtor: same numbers, reads overlap', async () => {
  const { res, body, queries, maxConcurrent } = await call(() =>
    insightsRouter.request('http://x/me/insights?period=30', auth('realtor'), env))
  assert.equal(res.status, 200)
  assert.equal(queries, 20)
  assert.ok(maxConcurrent >= 8, 'maxConcurrent ' + maxConcurrent)
  assert.deepEqual(body.cards.map((c: any) => [c.key, c.value, c.prev_value]),
    [['views', 90, 90], ['requests', 9, 6], ['showings', 9, 6], ['saves', 4, 4]])
  assert.deepEqual(body.rows.map((c: any) => [c.key, c.value, c.prev_value]),
    [['inquiries', 18, 12], ['messages', 0, 0], ['phone_taps', 15, 15], ['portal_views', 43, 47]])
})

test('p371 leads feed: 120 leads, privacy intact, batch reads overlap', async () => {
  const { res, body, queries, maxConcurrent } = await call(() =>
    leadsRouter.request('http://x/', auth('pro'), env))
  assert.equal(res.status, 200)
  assert.equal(queries, 16) // p449: +1 blocked-ids read (audit 132)
  assert.ok(maxConcurrent >= 6, 'maxConcurrent ' + maxConcurrent)
  assert.equal(body.total, 120)
  assert.equal(body.leads[0].id, 'proj0') // preferred-by-realtor still first
  assert.equal(body.leads[0].preferred_by_realtor, true)
  const p5 = body.leads.find((l: any) => l.id === 'proj5')
  const p6 = body.leads.find((l: any) => l.id === 'proj6')
  assert.equal(p5.i_quoted, true)
  assert.equal(p5.lat, 41.825) // exact location only after quoting (p370)
  assert.equal(p6.lat, null)
  assert.equal(p6.lng, null)
  assert.equal(p6.address, 'Local area')
  assert.equal(body.leads.filter((l: any) => l.i_saved).length, 12)
})

test('p371 lead detail + saved: same payloads, reads overlap', async () => {
  const detail = await call(() => leadsRouter.request('http://x/proj5', auth('pro'), env))
  assert.equal(detail.res.status, 200)
  assert.equal(detail.queries, 12) // p449: +1 blocked check (audit 132)
  assert.ok(detail.maxConcurrent >= 4, 'maxConcurrent ' + detail.maxConcurrent)
  assert.equal(detail.body.lead.id, 'proj5')
  assert.equal(detail.body.lead.i_quoted, true)
  const saved = await call(() => leadsRouter.request('http://x/saved', auth('pro'), env))
  assert.equal(saved.res.status, 200)
  assert.equal(saved.queries, 9) // p449: saved leads re-checked incl. blocks (audit 132/133)
  assert.ok(saved.maxConcurrent >= 3, 'maxConcurrent ' + saved.maxConcurrent)
  assert.equal(saved.body.leads.length, 12)
})

test('p371 affiliate: same totals, reads overlap after the release write', async () => {
  const { res, body, queries, maxConcurrent } = await call(() =>
    representativeRouter.request('http://x/me', auth('pro'), env))
  assert.equal(res.status, 200)
  assert.equal(queries, 10)
  assert.ok(maxConcurrent >= 4, 'maxConcurrent ' + maxConcurrent)
  assert.equal(body.representative.referral_code, 'REP371')
  assert.deepEqual(body.overview, {
    total_customers: 13, total_providers: 12, active_providers: 6, canceled_providers: 6,
    month_commission_cents: 2700, lifetime_commission_cents: 2700, pending_commission_cents: 2400,
    available_commission_cents: 2400, frozen_commission_cents: 0, paid_commission_cents: 2700,
    processing_commission_cents: 0, lifetime_earned_cents: 7500, lifetime_reversed_cents: 0,
  })
  assert.equal(body.payout_account.withdrawal_in_progress, true)
  assert.equal(body.referrals.length, 25)
  assert.equal(body.commissions.length, 25)
})

test('p371 affiliate: a due commission is still released before balances are read', async () => {
  const fresh = await seededDb()
  fresh.sqlite.prepare(
    `INSERT INTO representative_commissions (id,representative_id,service_provider_id,stripe_invoice_id,amount_cents,platform_amount_cents,status,created_at,release_at)
     VALUES ('com-due','pro1','ref1','in_due',300,999,'pending',?,?)`,
  ).run(iso(40), iso(1))
  const res = await representativeRouter.request('http://x/me', auth('pro'), fresh.env)
  const body = await res.json() as any
  assert.equal(res.status, 200)
  assert.equal(body.commissions.find((c: any) => c.id === 'com-due').status, 'available')
  assert.equal(body.overview.available_commission_cents, 2700)
})
