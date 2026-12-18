// #256 (Dec 18 2026): hourly jobs read bounded, oldest-first batches, and
// every reminder is claimed conditionally before it is sent, so two cron
// runs that overlap can never send the same reminder twice.
// Synthetic rows only, full migration chain, foreign keys ON. "Overlap" is
// real: two runs start together and interleave at every database await.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { runDeadlineReminders, runNoQuoteReminders, runJobReminders } from './services/hourlyJobs'
import { releaseDueCommissions } from './services/repCommission'
import {
  DEADLINE_SCAN_LIMIT, listDeadlinesForReminder, zonedDateKeyOffset, releaseDueReviews, REVIEW_RELEASE_LIMIT,
  expireDueJunkItRequests, JUNK_IT_EXPIRE_LIMIT,
  listDuePendingCommissions, DUE_COMMISSIONS_LIMIT,
  listRepresentativesDueAutoPayout,
} from './db/queries'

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

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'db/migrations')
export function world() {
  const sqlite = new DatabaseSync(':memory:')
  for (const f of readdirSync(migrationsDir).filter((x) => x.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(path.join(migrationsDir, f), 'utf8'))
  }
  sqlite.exec('PRAGMA foreign_keys = ON')
  const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
  const get = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).get(...a) as any
  const sent: { userId: string; type: string; payload: any }[] = []
  const notify = async (_env: any, userId: string, type: string, payload: any) => { sent.push({ userId, type, payload }) }
  const env = { DB: d1(sqlite), WORKER_ENV: 'local' } as any
  const user = (id: string, role: string) =>
    run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name) VALUES (?,?,?,'x','x',?)", id, role, id + '@example.com', id)
  return { sqlite, run, get, sent, notify, env, user }
}

const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString()
const DAY = 86400_000

test('#256 deadlines: two overlapping runs send each reminder once', async () => {
  const w = world()
  w.user('rl', 'realtor')
  w.run("INSERT INTO transactions (id,realtor_id,property_address,status) VALUES ('t1','rl','1 Main St','active')")
  w.run("INSERT INTO deadlines (id,transaction_id,kind,label,due_at,reminder_stage) VALUES ('d1','t1','inspection','Inspection',?,0)", iso(2 * DAY))
  w.run("INSERT INTO deadlines (id,transaction_id,kind,label,due_at,reminder_stage) VALUES ('d2','t1','closing','Closing',?,0)", iso(-DAY))
  const [a, b] = await Promise.all([runDeadlineReminders(w.env, w.notify), runDeadlineReminders(w.env, w.notify)])
  assert.equal(w.sent.length, 2, JSON.stringify(w.sent))
  assert.equal(a.sent + b.sent, 2)
  assert.equal(a.skipped + b.skipped, 2, 'the losing run skipped both')
  assert.deepEqual(w.sent.map((s) => s.payload.reminder_label).sort(), ['3 days', 'today'])
  // A third run an hour later finds nothing new for these tiers.
  await runDeadlineReminders(w.env, w.notify)
  assert.equal(w.sent.length, 2)
})

test('#256 deadlines: the scan is bounded, most urgent first, and skips far-off deadlines', async () => {
  const w = world()
  w.user('rl', 'realtor')
  w.run("INSERT INTO transactions (id,realtor_id,property_address,status) VALUES ('t1','rl','1 Main St','active')")
  const ins = w.sqlite.prepare("INSERT INTO deadlines (id,transaction_id,kind,label,due_at,reminder_stage) VALUES (?,'t1','other','x',?,0)")
  // Far-future deadlines are never read; they used to be scanned every hour.
  for (let i = 0; i < 50; i++) ins.run('far' + i, iso((30 + i) * DAY))
  for (let i = 0; i < DEADLINE_SCAN_LIMIT + 50; i++) ins.run('due' + String(i).padStart(4, '0'), iso(-DAY - i * 60_000))
  const due = await listDeadlinesForReminder(w.env.DB)
  assert.equal(due.length, 100, 'one run still sends at most 100')
  assert.ok(due.every((d: any) => String(d.id).startsWith('due')))
  // Oldest due first: the most overdue rows lead.
  assert.equal(due[0].id, 'due' + String(DEADLINE_SCAN_LIMIT + 49).padStart(4, '0'))
})

test('#256 no-quote reminders: two overlapping runs send each reminder once', async () => {
  const w = world()
  w.user('ho', 'homeowner')
  const old = iso(-2 * DAY)
  for (const id of ['p1', 'p2', 'p3']) {
    w.run("INSERT INTO projects (id,owner_id,title,category,status,created_at) VALUES (?,'ho','Fix it','Plumbing','open',?)", id, old)
  }
  const [a, b] = await Promise.all([runNoQuoteReminders(w.env, w.notify), runNoQuoteReminders(w.env, w.notify)])
  assert.equal(w.sent.length, 3, JSON.stringify(w.sent.map((s) => s.payload.project_id)))
  assert.equal(a.sent + b.sent, 3)
  assert.equal(a.skipped + b.skipped, 3)
  await runNoQuoteReminders(w.env, w.notify)
  assert.equal(w.sent.length, 3)
})

test('#256 job reminders: two overlapping runs send each day-before and day-of reminder once', async () => {
  const w = world()
  w.user('ho', 'homeowner'); w.user('pr', 'pro')
  const ins = w.sqlite.prepare(
    "INSERT INTO bookings (id,source_type,source_id,homeowner_id,pro_id,amount_cents,scheduled_at,status) VALUES (?,'quote',?,'ho','pr',0,?,'confirmed')")
  ins.run('bTomorrow', 'src1', zonedDateKeyOffset(1))
  ins.run('bToday', 'src2', zonedDateKeyOffset(0))
  const [a, b] = await Promise.all([runJobReminders(w.env, w.notify), runJobReminders(w.env, w.notify)])
  assert.deepEqual(w.sent.map((s) => `${s.payload.booking_id}:${s.payload.reason}`).sort(),
    ['bToday:day_of_reminder', 'bTomorrow:day_before_reminder'])
  assert.equal(a.skipped + b.skipped, 2)
  await runJobReminders(w.env, w.notify)
  assert.equal(w.sent.length, 2)
})

function reviewWorld(bookings: number) {
  const w = world()
  w.user('ho', 'homeowner'); w.user('pr', 'pro')
  const old = new Date(Date.now() - 10 * DAY)
  const b = w.sqlite.prepare(
    "INSERT INTO bookings (id,source_type,source_id,homeowner_id,pro_id,amount_cents,status,completed_at) VALUES (?,'quote',?,'ho','pr',0,'completed',?)")
  const r = w.sqlite.prepare(
    "INSERT INTO reviews (id,booking_id,author_id,target_id,direction,rating,is_published,created_at) VALUES (?,?,?,?,?,5,0,?)")
  for (let i = 0; i < bookings; i++) {
    const at = new Date(old.getTime() + i * 60_000).toISOString()
    b.run('bk' + i, 'src' + i, at)
    r.run('rv' + i, 'bk' + i, 'ho', 'pr', 'hw_to_pro', at)
  }
  return w
}

test('#256 review release: two overlapping runs release and return each review once', async () => {
  const w = reviewWorld(3)
  const [a, b] = await Promise.all([releaseDueReviews(w.env.DB), releaseDueReviews(w.env.DB)])
  assert.deepEqual([...a, ...b].map((r) => r.id).sort(), ['rv0', 'rv1', 'rv2'], 'each released review is returned (and so notified) by one run only')
  assert.equal(w.get('SELECT COUNT(*) n FROM reviews WHERE is_published = 1').n, 3)
  assert.deepEqual(await releaseDueReviews(w.env.DB), [])
})

test('#256 review release: one run is bounded, oldest first', async () => {
  const w = reviewWorld(REVIEW_RELEASE_LIMIT + 5)
  const first = await releaseDueReviews(w.env.DB)
  assert.equal(first.length, REVIEW_RELEASE_LIMIT)
  assert.equal(first[0].id, 'rv0')
  const second = await releaseDueReviews(w.env.DB)
  assert.deepEqual(second.map((r) => r.id), ['rv200', 'rv201', 'rv202', 'rv203', 'rv204'])
})

test('#256 Junk It expiry: bounded, longest-overdue first, overlapping runs expire each once', async () => {
  const w = world()
  w.user('ho', 'homeowner')
  const ins = w.sqlite.prepare(
    "INSERT INTO junk_it_requests (id,owner_id,status,description,photo_keys,address,expires_at) VALUES (?,'ho','active','junk','[]','1 Main St',?)")
  for (let i = 0; i < JUNK_IT_EXPIRE_LIMIT + 3; i++) ins.run('j' + String(i).padStart(3, '0'), iso(-DAY - (JUNK_IT_EXPIRE_LIMIT + 3 - i) * 60_000))
  ins.run('fresh', iso(DAY))
  const [a, b] = await Promise.all([expireDueJunkItRequests(w.env.DB), expireDueJunkItRequests(w.env.DB)])
  assert.equal(a.length + b.length, JUNK_IT_EXPIRE_LIMIT, 'each run reads at most the limit; together they expire each row once')
  assert.equal(new Set([...a, ...b].map((r) => r.id)).size, JUNK_IT_EXPIRE_LIMIT)
  assert.ok([...a, ...b].some((r) => r.id === 'j000'), 'the longest-overdue goes first')
  const rest = await expireDueJunkItRequests(w.env.DB)
  assert.deepEqual(rest.map((r) => r.id), ['j200', 'j201', 'j202'])
  assert.equal(w.get("SELECT status FROM junk_it_requests WHERE id='fresh'").status, 'active')
})

test('#256 due commissions: the hourly read is bounded, oldest hold first; overlapping runs release each once', async () => {
  const w = world()
  w.user('rep1', 'representative'); w.user('sp1', 'pro')
  w.run("INSERT INTO representatives (user_id, referral_code, status) VALUES ('rep1','REP1','active')")
  const ins = w.sqlite.prepare(
    "INSERT INTO representative_commissions (id, representative_id, service_provider_id, stripe_invoice_id, amount_cents, platform_amount_cents, status, release_at) VALUES (?1, 'rep1', 'sp1', 'in_' || ?1, 100, 900, 'pending', ?2)")
  const n = DUE_COMMISSIONS_LIMIT + 7
  for (let i = 0; i < n; i++) ins.run('c' + String(i).padStart(4, '0'), new Date(Date.now() - (n - i) * 60_000).toISOString())
  const page = await listDuePendingCommissions(w.env.DB, new Date().toISOString())
  assert.equal(page.length, DUE_COMMISSIONS_LIMIT)
  assert.equal(page[0].id, 'c0000')
  // The single-representative path (used by a withdraw) still sees all.
  assert.equal((await listDuePendingCommissions(w.env.DB, new Date().toISOString(), 'rep1')).length, n)
  const [a, b] = await Promise.all([releaseDueCommissions(w.env), releaseDueCommissions(w.env)])
  assert.equal(a + b, DUE_COMMISSIONS_LIMIT, 'together the two runs release the first batch once')
  assert.equal(await releaseDueCommissions(w.env), 7)
  assert.equal(w.get("SELECT COUNT(*) n FROM representative_commissions WHERE status = 'available'").n, n)
})

test('#256 auto-payout: the representative read is bounded, longest-waiting first', async () => {
  const w = world()
  w.user('sp1', 'pro')
  const reps = 5
  for (let i = 0; i < reps; i++) {
    const id = 'rep' + i
    w.user(id, 'representative')
    w.run("INSERT INTO representatives (user_id, referral_code, status) VALUES (?, ?, 'active')", id, 'R' + i)
    // rep4 has waited longest, rep0 the least.
    w.run(`INSERT INTO representative_commissions (id, representative_id, service_provider_id, stripe_invoice_id, amount_cents, platform_amount_cents, status, available_at)
           VALUES (?, ?, 'sp1', ?, 2000, 900, 'available', ?)`, 'ac' + i, id, 'in_ac' + i, iso(-(i + 1) * DAY))
  }
  const page = await listRepresentativesDueAutoPayout(w.env.DB, 1500, 3)
  assert.deepEqual(page.map((r) => r.user_id), ['rep4', 'rep3', 'rep2'])
  assert.equal((await listRepresentativesDueAutoPayout(w.env.DB, 1500)).length, reps, 'default limit covers today’s counts')
})
