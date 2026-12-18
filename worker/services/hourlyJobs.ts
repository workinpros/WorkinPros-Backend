// #256 (Dec 18 2026): the hourly reminder jobs, one function each, so the
// claim-then-send rule can be tested against two overlapping runs.
//
// The rule for every job here: read a bounded, oldest-first batch, then for
// each row win a CONDITIONAL claim (an UPDATE whose WHERE still requires the
// unclaimed state) before sending. Two cron runs that overlap both read the
// same rows, but only one of them can win each claim, so a reminder goes out
// at most once. A failed send after a won claim skips one reminder instead of
// repeating it — the better failure mode.
import { createNotification } from './notify'
import {
  listDeadlinesForReminder, markDeadlineReminderStage,
  listProjectsNeedingQuoteReminder, markProjectNoQuoteNotified,
} from '../db/queries'

export type Notify = (env: any, userId: string, type: string, payload: Record<string, unknown>) => Promise<unknown>

const defaultNotify: Notify = (env, userId, type, payload) => createNotification(env, userId, type as any, payload as any)

/** Realtor deadline reminders (7d / 3d / 1d / day-of). */
export async function runDeadlineReminders(env: any, notify: Notify = defaultNotify): Promise<{ sent: number; skipped: number }> {
  let sent = 0
  let skipped = 0
  for (const d of await listDeadlinesForReminder(env.DB)) {
    try {
      if (!(await markDeadlineReminderStage(env.DB, d.id, d.reminder_tier))) { skipped++; continue }
      await notify(env, d.realtor_id, 'deadline_reminder', {
        deadline_kind: d.kind, label: d.label, due_at: d.due_at,
        transaction_id: d.transaction_id, reminder_label: d.reminder_label,
        property_address: d.property_address,
      })
      sent++
    } catch (err) { console.error('[scheduled] deadline reminder failed', d.id, err) }
  }
  return { sent, skipped }
}

/** Homeowner "no quotes yet" reminder, once per project after 24 hours. */
export async function runNoQuoteReminders(env: any, notify: Notify = defaultNotify): Promise<{ sent: number; skipped: number }> {
  let sent = 0
  let skipped = 0
  for (const p of await listProjectsNeedingQuoteReminder(env.DB)) {
    try {
      if (!(await markProjectNoQuoteNotified(env.DB, p.id))) { skipped++; continue }
      await notify(env, p.owner_id, 'no_quotes_reminder', {
        project_id: p.id, title: p.title, category: p.category,
      })
      sent++
    } catch (err) { console.error('[scheduled] no-quote reminder failed', p.id, err) }
  }
  return { sent, skipped }
}
