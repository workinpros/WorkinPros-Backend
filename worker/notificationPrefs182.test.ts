import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  getNotificationPreferences, mergePreferenceMatrix, saveNotificationPreferences,
} from './db/queries'

// Minimal in-memory D1 stand-in for the one-row prefs table.
function fakeDb() {
  const rows = new Map<string, string>()
  const db: any = {
    prepare(sql: string) {
      let bound: any[] = []
      const stmt: any = {
        bind(...args: any[]) { bound = args; return stmt },
        async first() {
          if (sql.includes('SELECT matrix')) {
            const m = rows.get(bound[0])
            return m === undefined ? null : { matrix: m }
          }
          return null
        },
        async run() {
          if (sql.includes('INSERT INTO notification_preferences')) {
            rows.set(bound[0], bound[1])
            return { meta: { changes: 1 } }
          }
          return { meta: { changes: 0 } }
        },
      }
      return stmt
    },
  }
  return { db, rows }
}

test('#182: merge keeps keys the save did not send', () => {
  const stored = {
    deadlines: { email: true, in_app: true },
    _settings: { toggles: { t_email_notifications: true, t_new_lead: true } },
    _channels: { email: true },
  }
  const merged = mergePreferenceMatrix(stored, { requests: { email: false } })
  assert.equal(merged.requests.email, false)
  assert.equal(merged.deadlines.email, true)
  assert.equal(merged._settings.toggles.t_new_lead, true)
})

test('#182: nested toggles merge key by key; scalars and arrays replace', () => {
  const stored = { _settings: { toggles: { a: true, b: true } }, groups: [1, 2], level: 1 }
  const merged = mergePreferenceMatrix(stored, {
    _settings: { toggles: { b: false } }, groups: [3], level: 2,
  })
  assert.deepEqual(merged._settings.toggles, { a: true, b: false })
  assert.deepEqual(merged.groups, [3])
  assert.equal(merged.level, 2)
})

test('#182: two partial saves from different screens accumulate', async () => {
  const { db } = fakeDb()
  await saveNotificationPreferences(db, 'u1', { deadlines: { email: false } })
  await saveNotificationPreferences(db, 'u1', { requests: { email: false } })
  const prefs = await getNotificationPreferences(db, 'u1')
  assert.equal(prefs.deadlines.email, false)
  assert.equal(prefs.requests.email, false)
  // A later partial save touching one key leaves the other alone.
  await saveNotificationPreferences(db, 'u1', { deadlines: { email: true } })
  const after = await getNotificationPreferences(db, 'u1')
  assert.equal(after.deadlines.email, true)
  assert.equal(after.requests.email, false)
})
