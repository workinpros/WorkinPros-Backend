// Realtor Calendar email reminders (Gabriel, Dec 16 2026): one email
// per (event, reminder setting, event start), claimed atomically in
// the DB. starts_at is a UTC instant from both clients (app and site
// send toISOString(); the worker re-normalizes), so these fixed-clock
// cases are timezone-exact. Email is a capturing stub — nothing real
// is ever sent here.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { runCalendarEmailReminders } from './services/calendarReminders'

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
  }
}

const sqlite = new DatabaseSync(':memory:')
const here = path.dirname(fileURLToPath(import.meta.url))
const dir = path.join(here, 'db/migrations')
for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(path.join(dir, f), 'utf8'))
}
const run = (sql: string, ...a: SQLInputValue[]) => sqlite.prepare(sql).run(...a)
const NOW = new Date('2026-12-16T12:00:00.000Z')
const iso = (s: string) => new Date(s).toISOString()

run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,status) VALUES ('r1','realtor','r1@example.com','x','x','Realtor One','active')")
run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,status) VALUES ('r2','realtor','r2@example.com','x','x','Suspended','suspended')")
run("INSERT INTO users (id,role,email,password_hash,password_salt,full_name,status) VALUES ('h1','homeowner','h1@example.com','x','x','Owner','active')")

run("INSERT INTO subscriptions (id,user_id,plan,status,current_period_end) VALUES ('sub-r1','r1','realtor_monthly','active','2027-12-16T00:00:00.000Z')")
function event(id: string, starts: string, reminder: number | null, owner = 'r1', title = id) {
  run(
    'INSERT INTO realtor_events (id, realtor_id, title, kind, starts_at, reminder_minutes) VALUES (?, ?, ?, ?, ?, ?)',
    id, owner, title, 'showing', iso(starts), reminder,
  )
}

const sentMail: any[] = []
let failNext = false
const env = {
  DB: d1(sqlite),
  WORKER_ENV: 'local',
  PUBLIC_ORIGIN: 'https://www.workinpros.com',
  EMAIL_FROM: 'noreply@workinpros.com',
  EMAIL: {
    async send(msg: any) {
      if (failNext) { failNext = false; throw new Error('stub send failure') }
      sentMail.push(msg)
      return { messageId: 'stub' }
    },
  },
} as any

test('calendar email reminders: due set, dedupe, edits, delete, past, retry, batch', async () => {
  event('due60', '2026-12-16T12:30:00Z', 60, 'r1', 'Showing on Elm St')
  event('notdue60', '2026-12-16T14:00:00Z', 60)
  event('day', '2026-12-17T11:00:00Z', 1440)
  event('atTime', '2026-12-16T12:00:00Z', 0)
  event('atTimeLate', '2026-12-16T11:50:00Z', 0) // inside 15-min grace
  event('atTimeOld', '2026-12-16T11:40:00Z', 0) // past grace: never
  event('past60', '2026-12-16T11:55:00Z', 60) // already started: never
  event('none', '2026-12-16T12:30:00Z', null)
  event('homeownerRow', '2026-12-16T12:30:00Z', 60, 'h1')
  event('suspendedRow', '2026-12-16T12:30:00Z', 60, 'r2')

  const first = await runCalendarEmailReminders(env, NOW)
  assert.deepEqual(first, { due: 4, sent: 4, failed: 0, skipped: 0 })
  assert.equal(sentMail.length, 4)
  assert.ok(sentMail.every((m) => m.to === 'r1@example.com'))
  const elm = sentMail.find((m) => m.subject === 'Reminder: Showing on Elm St')
  assert.ok(elm, 'due 1-hour reminder emailed')
  assert.match(elm.text, /1 hour before/)
  assert.match(elm.text, /\/realtor-schedule/)
  // No display timezone is stored, so no guessed clock time is printed.
  assert.doesNotMatch(elm.text, /12:30|2026-12-16T/)

  // Same run again: claims make it a no-op, not a second email.
  assert.deepEqual(await runCalendarEmailReminders(env, NOW),
    { due: 0, sent: 0, failed: 0, skipped: 0 })

  // Overlapping runs over one fresh due reminder send exactly one.
  event('race', '2026-12-16T12:20:00Z', 60)
  const [a, b] = await Promise.all([
    runCalendarEmailReminders(env, NOW),
    runCalendarEmailReminders(env, NOW),
  ])
  assert.equal(a.sent + b.sent, 1)

  // Editing the time is a new tuple: one new reminder. Editing only
  // the title, or editing back to an already-sent tuple, sends none.
  run("UPDATE realtor_events SET starts_at = ? WHERE id = 'due60'", iso('2026-12-16T12:45:00Z'))
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 1)
  run("UPDATE realtor_events SET title = 'Renamed showing' WHERE id = 'due60'")
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)
  run("UPDATE realtor_events SET starts_at = ? WHERE id = 'due60'", iso('2026-12-16T12:30:00Z'))
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)

  // Editing the reminder setting reschedules: at-time fires at start.
  run("UPDATE realtor_events SET reminder_minutes = 0 WHERE id = 'due60'")
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0) // not yet
  assert.equal(
    (await runCalendarEmailReminders(env, new Date('2026-12-16T12:30:00Z'))).sent, 1)

  // Deleted before the run: nothing.
  event('deleted', '2026-12-16T12:40:00Z', 60)
  run("DELETE FROM realtor_events WHERE id = 'deleted'")
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)

  // A failed send releases the claim and retries while still due.
  event('retry', '2026-12-16T12:50:00Z', 60)
  failNext = true
  const failed = await runCalendarEmailReminders(env, NOW)
  assert.deepEqual([failed.sent, failed.failed], [0, 1])
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 1)
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)

  // Bounded batch: 105 due reminders take two runs, none twice.
  for (let i = 0; i < 105; i++) event(`bulk${i}`, '2026-12-16T12:55:00Z', 60)
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 100)
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 5)
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)
})

test('calendar reminders are wired to a 5-minute cron, times stay UTC instants', () => {
  const index = readFileSync(path.join(here, 'index.ts'), 'utf8')
  assert.match(index, /CALENDAR_REMINDER_CRON/)
  assert.match(index, /calendar-email-reminders/)
  const toml = readFileSync(path.join(here, '..', 'wrangler.toml'), 'utf8')
  const cronLines = toml.split('\n').filter((l) => l.startsWith('crons ='))
  assert.ok(cronLines.length >= 2 && cronLines.every((l) => l.includes('*/5 * * * *')),
    'production and staging both carry the 5-minute trigger')
  // The stored start is re-normalized to a UTC instant on write.
  const route = readFileSync(path.join(here, 'routes/realtorCalendar.ts'), 'utf8')
  assert.match(route, /starts_at: start\.toISOString\(\)/)
})

test('#181: the Settings master email toggle stops calendar reminders', async () => {
  const setPrefs = (matrix: unknown) => run(
    `INSERT INTO notification_preferences (user_id, matrix) VALUES ('r1', ?)
     ON CONFLICT(user_id) DO UPDATE SET matrix = excluded.matrix`,
    JSON.stringify(matrix))
  // _settings.toggles form (the Settings page's saved shape).
  event('sw1', '2026-12-16T12:30:00Z', 60)
  setPrefs({ _settings: { toggles: { t_email_notifications: false } } })
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)
  // _rows label form (the notification-preferences page's saved shape).
  event('sw2', '2026-12-16T12:35:00Z', 60)
  setPrefs({ _rows: { 'Email notifications': false } })
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)
  // The global Email channel toggle (already honored before #181).
  event('sw3', '2026-12-16T12:40:00Z', 60)
  setPrefs({ _channels: { email: false } })
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 0)
  // Toggle back on: all three still-due reminders send (the filter
  // runs before claiming, so nothing was claimed while off).
  setPrefs({ _settings: { toggles: { t_email_notifications: true } } })
  assert.equal((await runCalendarEmailReminders(env, NOW)).sent, 3)
  run("DELETE FROM notification_preferences WHERE user_id = 'r1'")
})
