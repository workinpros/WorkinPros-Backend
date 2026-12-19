// #135 (Dec 19 2026, Gabriel's ruling): projects close 30 days after
// posting — the owner is warned 3 days before — and a sent quote
// stays acceptable for 14 days. Synthetic rows only, full migration
// chain, foreign keys ON; the hourly runners are driven directly
// with a recording notify, including two overlapping runs.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { runProjectExpiryWarnings, runProjectExpiries } from './services/hourlyJobs'
import { listOpenProjects } from './db/queries'
import {
  PROJECT_TTL_MS, QUOTE_TTL_MS, effectiveQuoteStatus, projectExpiryFields, quoteExpiryFields,
} from './services/expiry'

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
function world() {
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
  const project = (id: string, owner: string, status: string, createdMsAgo: number) => {
    const ts = new Date(Date.now() - createdMsAgo).toISOString()
    run(
      'INSERT INTO projects (id, owner_id, title, category, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
      id, owner, 'Job ' + id, 'Plumbing', status, ts, ts,
    )
  }
  return { sqlite, run, get, sent, notify, env, user, project }
}

const DAY = 86400_000

test('#135 helpers: quote effective status turns at exactly 14 days', () => {
  const now = Date.now()
  const at = (msAgo: number) => new Date(now - msAgo).toISOString()
  assert.equal(effectiveQuoteStatus({ status: 'sent', created_at: at(13 * DAY) }, now), 'sent')
  assert.equal(effectiveQuoteStatus({ status: 'sent', created_at: at(QUOTE_TTL_MS - 1000) }, now), 'sent')
  assert.equal(effectiveQuoteStatus({ status: 'sent', created_at: at(QUOTE_TTL_MS + 1000) }, now), 'expired')
  assert.equal(effectiveQuoteStatus({ status: 'sent', created_at: at(40 * DAY) }, now), 'expired')
  // A decided quote never expires retroactively.
  assert.equal(effectiveQuoteStatus({ status: 'accepted', created_at: at(40 * DAY) }, now), 'accepted')
  assert.equal(effectiveQuoteStatus({ status: 'declined', created_at: at(40 * DAY) }, now), 'declined')
  const f = quoteExpiryFields({ status: 'sent', created_at: at(DAY) }, now)
  assert.equal(f.days_left, 13)
  // The codebase ISO format truncates to whole milliseconds groups
  // ('.000Z'), so the expiry lands within a second of the exact TTL.
  const qDelta = new Date(f.expires_at).getTime() - (now - DAY)
  assert.ok(qDelta <= QUOTE_TTL_MS && qDelta > QUOTE_TTL_MS - 1000, String(qDelta))
})

test('#135 helpers: project payload fields (expires_at / days_left / expired)', () => {
  const now = Date.now()
  const at = (msAgo: number) => new Date(now - msAgo).toISOString()
  const fresh = projectExpiryFields({ status: 'open', created_at: at(0) }, now)
  assert.equal(fresh.expired, false)
  assert.equal(fresh.days_left, 30)
  const pDelta = new Date(fresh.expires_at).getTime() - now
  assert.ok(pDelta <= PROJECT_TTL_MS && pDelta > PROJECT_TTL_MS - 1000, String(pDelta))
  const late = projectExpiryFields({ status: 'quoted', created_at: at(29 * DAY) }, now)
  assert.equal(late.expired, false)
  assert.equal(late.days_left, 1)
  const old = projectExpiryFields({ status: 'open', created_at: at(31 * DAY) }, now)
  assert.equal(old.expired, true)
  assert.equal(old.days_left, 0)
  // Hired / finished work never reads expired, however old it is.
  for (const status of ['booked', 'in_progress', 'completed', 'cancelled']) {
    const f = projectExpiryFields({ status, created_at: at(90 * DAY) }, now)
    assert.equal(f.expired, false, status)
    assert.equal(f.days_left, null, status)
  }
  // The stamped close reads expired even inside the TTL (defensive).
  const stamped = projectExpiryFields(
    { status: 'closed', created_at: at(DAY), expired_at: at(0) }, now)
  assert.equal(stamped.expired, true)
})

test('#135 warnings: owner warned once, 3 days out, only for live projects', async () => {
  const w = world()
  w.user('home', 'homeowner')
  w.project('p-early', 'home', 'open', 20 * DAY)          // too early
  w.project('p-due', 'home', 'open', 27 * DAY + 3_600_000) // inside the warn window
  w.project('p-due-q', 'home', 'quoted', 28 * DAY)         // quoted counts too
  w.project('p-booked', 'home', 'booked', 28 * DAY)        // hired: never warned
  w.project('p-done', 'home', 'completed', 28 * DAY)       // finished: never warned
  const [a, b] = await Promise.all([
    runProjectExpiryWarnings(w.env, w.notify), runProjectExpiryWarnings(w.env, w.notify),
  ])
  assert.equal(a.sent + b.sent, 2, JSON.stringify(w.sent))
  assert.deepEqual(w.sent.map((s) => s.payload.project_id).sort(), ['p-due', 'p-due-q'])
  assert.ok(w.sent.every((s) => s.type === 'project_expiring_soon' && s.userId === 'home'))
  const due = w.sent.find((s) => s.payload.project_id === 'p-due')
  assert.ok(due)
  assert.equal(due.payload.days_left, 3)
  assert.ok(typeof due.payload.expires_at === 'string' && due.payload.expires_at.length > 0)
  // An hour later: nothing re-sends.
  const c = await runProjectExpiryWarnings(w.env, w.notify)
  assert.equal(c.sent, 0)
  assert.equal(w.sent.length, 2)
  // The claim stamp is on the rows.
  assert.ok(w.get("SELECT expiry_warned_at FROM projects WHERE id='p-due'").expiry_warned_at)
  assert.equal(w.get("SELECT expiry_warned_at FROM projects WHERE id='p-early'").expiry_warned_at, null)
})

test('#135 expiry: live projects past 30 days close + stamp; hired/done untouched', async () => {
  const w = world()
  w.user('home', 'homeowner')
  w.project('p-open-old', 'home', 'open', 31 * DAY)
  w.project('p-quoted-old', 'home', 'quoted', 45 * DAY)
  w.project('p-open-young', 'home', 'open', 29 * DAY)
  w.project('p-booked', 'home', 'booked', 45 * DAY)
  w.project('p-prog', 'home', 'in_progress', 45 * DAY)
  w.project('p-done', 'home', 'completed', 45 * DAY)
  w.project('p-canc', 'home', 'cancelled', 45 * DAY)
  const [a, b] = await Promise.all([
    runProjectExpiries(w.env, w.notify), runProjectExpiries(w.env, w.notify),
  ])
  assert.equal(a.sent + b.sent, 2, JSON.stringify(w.sent))
  assert.deepEqual(w.sent.map((s) => s.payload.project_id).sort(), ['p-open-old', 'p-quoted-old'])
  assert.ok(w.sent.every((s) => s.type === 'project_expired' && s.userId === 'home'))
  for (const id of ['p-open-old', 'p-quoted-old']) {
    const row = w.get('SELECT status, expired_at FROM projects WHERE id=?', id)
    assert.equal(row.status, 'closed', id)
    assert.ok(row.expired_at, id)
  }
  for (const [id, status] of [['p-open-young', 'open'], ['p-booked', 'booked'],
    ['p-prog', 'in_progress'], ['p-done', 'completed'], ['p-canc', 'cancelled']] as const) {
    const row = w.get('SELECT status, expired_at FROM projects WHERE id=?', id)
    assert.equal(row.status, status, id)
    assert.equal(row.expired_at, null, id)
  }
  // A later run finds nothing new.
  const c = await runProjectExpiries(w.env, w.notify)
  assert.equal(c.sent, 0)
})

test('#135 feed: a 30+ day old live project stops feeding Leads at once', async () => {
  const w = world()
  w.user('home', 'homeowner')
  w.project('p-fresh', 'home', 'open', DAY)
  w.project('p-stale', 'home', 'open', 31 * DAY)
  w.project('p-stale-q', 'home', 'quoted', 60 * DAY)
  const rows = await listOpenProjects(w.env.DB, {})
  assert.deepEqual(rows.map((r) => r.id), ['p-fresh'])
})
