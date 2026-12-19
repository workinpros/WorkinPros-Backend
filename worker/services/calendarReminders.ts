// Realtor Calendar email reminders (Gabriel, Dec 16 2026).
//
// Timezone evidence: both clients send a real instant, never a bare
// clock time. The app sends Date.toISOString() from its local picker
// (mobile realtorCalendarScreen saveEvent), the website builds a
// local Date from its date+time inputs and sends toISOString()
// (frontend realtorCalendar.calendarEventPayload), and the worker
// re-normalizes with new Date(...).toISOString() before storing
// (routes/realtorCalendar cleanEvent). So starts_at is UTC and the
// fire instant below is exact in every timezone. What we do NOT
// know is the realtor's display timezone (nothing stores it), so
// the email never prints a clock time — it names the event and
// links to the calendar, where the time shows in their own zone.
//
// Once per (event, reminder setting, event start): the claim row in
// realtor_event_email_reminders (migration 0103) has that tuple as
// its primary key, and INSERT OR IGNORE is the atomic claim, so
// overlapping cron runs can never double-send. Editing the time or
// the reminder is a new tuple and legitimately reschedules; editing
// anything else, or editing back to an already-sent tuple, sends
// nothing. Deleted events and no-reminder events never select.
//
// Catch-up, not a narrow window: a reminder is due from its fire
// instant until the event starts (an at-time reminder gets 15
// minutes past the start), so a missed cron run, a late-created
// event, or the first run after deploy still sends one useful
// email instead of dropping it. Past events never send. A failed
// send releases its claim and retries on a later run while still
// due; a worker killed mid-send leaves the claim, which can skip
// one reminder but can never spam (same failure choice as the
// deadline/consult reminders in index.ts).

import type { Env } from '../types'
import { actionEmail, sendEmail } from './email'
import { publicOrigin } from './origin'
import { emailChannelEnabled } from './notify'

/** The 5-minute trigger in wrangler.toml; the hourly run also runs this job. */
export const CALENDAR_REMINDER_CRON = '*/5 * * * *'

const BATCH = 100
const AT_TIME_GRACE_SECONDS = 15 * 60
const MAX_REMINDER_MINUTES = 1440

const KIND_LABELS: Record<string, string> = {
  appointment: 'Appointment',
  meeting: 'Meeting',
  showing: 'Showing',
  other: 'Calendar event',
}

function reminderEmail(env: Env, row: any) {
  const title = String(row.title || 'Your calendar event')
  const kind = KIND_LABELS[String(row.kind)] || 'Calendar event'
  const minutes = Number(row.reminder_minutes)
  const lead = minutes === 0
    ? 'It is time for this event.'
    : minutes === 60
      ? 'You asked for a reminder 1 hour before this event.'
      : 'You asked for a reminder 1 day before this event.'
  return actionEmail(
    row.email,
    `Reminder: ${title}`,
    title,
    `${kind} reminder.\n\n${lead} Open your calendar to see the time and details.`,
    'Open your calendar',
    `${publicOrigin(env)}/realtor-schedule`,
  )
}

export async function runCalendarEmailReminders(
  env: Env,
  now: Date = new Date(),
): Promise<{ due: number; sent: number; failed: number; skipped: number }> {
  const nowSec = Math.floor(now.getTime() / 1000)
  // Indexable bounds first (reminder is at most 1 day, grace at most
  // 15 minutes past the start), then the exact fire-instant rule.
  const earliest = new Date((nowSec - AT_TIME_GRACE_SECONDS) * 1000).toISOString()
  const latest = new Date((nowSec + MAX_REMINDER_MINUTES * 60) * 1000).toISOString()
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.title, e.kind, e.starts_at, e.reminder_minutes, u.email, np.matrix AS prefs_matrix
       FROM realtor_events e
       JOIN users u ON u.id = e.realtor_id
       JOIN subscriptions sub ON sub.user_id = e.realtor_id
         AND sub.status IN ('active','trialing')
         AND (sub.current_period_end IS NULL OR sub.current_period_end > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       LEFT JOIN notification_preferences np ON np.user_id = e.realtor_id
      WHERE e.reminder_minutes IN (0, 60, 1440)
        AND e.starts_at > ? AND e.starts_at <= ?
        AND u.role = 'realtor' AND u.status = 'active'
        AND u.deleted_at IS NULL AND u.email <> ''
        AND CAST(strftime('%s', e.starts_at) AS INTEGER) - e.reminder_minutes * 60 <= ?
        AND (CAST(strftime('%s', e.starts_at) AS INTEGER) > ?
             OR (e.reminder_minutes = 0
                 AND CAST(strftime('%s', e.starts_at) AS INTEGER) > ?))
        AND NOT EXISTS (
          SELECT 1 FROM realtor_event_email_reminders r
           WHERE r.event_id = e.id
             AND r.reminder_minutes = e.reminder_minutes
             AND r.starts_at = e.starts_at)
      ORDER BY e.starts_at ASC
      LIMIT ${BATCH}`,
  ).bind(earliest, latest, nowSec, nowSec, nowSec - AT_TIME_GRACE_SECONDS).all<any>()

  // Dec 16: the deadlines email switch (and global email off) stops these.
  // #181: the Settings master "Email notifications" toggle stops them
  // too — emailChannelEnabled is the same verdict every notification
  // email honors (it folds _settings.toggles + _rows + _channels).
  const due = (results ?? []).filter((row: any) => {
    try {
      const prefs = JSON.parse(row.prefs_matrix || '{}')
      return prefs?.deadlines?.email !== false && emailChannelEnabled(prefs)
    } catch { return true }
  })
  let sent = 0
  let failed = 0
  let skipped = 0
  for (const row of due) {
    try {
      const claim = await env.DB.prepare(
        `INSERT OR IGNORE INTO realtor_event_email_reminders
           (event_id, reminder_minutes, starts_at, claimed_at)
         VALUES (?, ?, ?, ?)`,
      ).bind(row.id, row.reminder_minutes, row.starts_at, now.toISOString()).run()
      if ((claim.meta?.changes ?? 0) !== 1) {
        skipped++ // another run claimed this exact reminder first
        continue
      }
      const res = await sendEmail(env, reminderEmail(env, row))
      if (res.ok) {
        sent++
        await env.DB.prepare(
          `UPDATE realtor_event_email_reminders SET sent_at = ?
            WHERE event_id = ? AND reminder_minutes = ? AND starts_at = ?`,
        ).bind(new Date().toISOString(), row.id, row.reminder_minutes, row.starts_at).run()
      } else {
        failed++
        // Release only our unsent claim so a later run can retry
        // while the reminder is still due.
        await env.DB.prepare(
          `DELETE FROM realtor_event_email_reminders
            WHERE event_id = ? AND reminder_minutes = ? AND starts_at = ?
              AND sent_at IS NULL`,
        ).bind(row.id, row.reminder_minutes, row.starts_at).run()
        console.error('[calendar-reminder] email failed', row.id, res.error)
      }
    } catch (err) {
      failed++
      console.error('[calendar-reminder] failed', row.id, err)
    }
  }
  return { due: due.length, sent, failed, skipped }
}
