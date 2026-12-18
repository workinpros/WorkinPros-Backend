// Realtor personal calendar — private to the realtor.
// GET /realtor/calendar returns the realtor's Buy & Sell deadlines (read from
// the deadlines table, joined with their transaction + client) together with
// their own calendar events. Events are full CRUD under /realtor/events.
// This is NOT a booking system: no homeowner requests, no consult hours.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import {
  listRealtorCalendarDeadlines, listRealtorEvents, getRealtorEvent,
  createRealtorEvent, updateRealtorEvent, deleteRealtorEvent,
} from '../db/queries'

export const realtorCalendarRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
realtorCalendarRouter.use('/realtor/calendar', sessionGuard, requireRole('realtor'), requireActiveSubscription)
realtorCalendarRouter.use('/realtor/events', sessionGuard, requireRole('realtor'), requireActiveSubscription)
realtorCalendarRouter.use('/realtor/events/*', sessionGuard, requireRole('realtor'), requireActiveSubscription)

const EVENT_KINDS = new Set(['appointment', 'meeting', 'showing', 'other'])
const REMINDER_CHOICES = new Set([0, 60, 1440])

function cleanEvent(b: any) {
  if (!b || typeof b !== 'object') return null
  const title = typeof b.title === 'string' ? b.title.trim() : ''
  if (!title || title.length > 160) return null
  const kind = typeof b.kind === 'string' && EVENT_KINDS.has(b.kind) ? b.kind : null
  if (!kind) return null
  const startsAt = typeof b.starts_at === 'string' ? b.starts_at : ''
  const start = new Date(startsAt)
  if (!startsAt || Number.isNaN(start.getTime())) return null
  let endsAt: string | null = null
  if (b.ends_at != null && b.ends_at !== '') {
    const end = new Date(b.ends_at)
    if (Number.isNaN(end.getTime()) || end.getTime() < start.getTime()) return null
    endsAt = end.toISOString()
  }
  const notes = typeof b.notes === 'string' && b.notes.trim() ? b.notes.trim().slice(0, 500) : null
  let reminder: number | null = null
  if (b.reminder_minutes != null) {
    if (!REMINDER_CHOICES.has(b.reminder_minutes)) return null
    reminder = b.reminder_minutes
  }
  return {
    title,
    kind,
    starts_at: start.toISOString(),
    ends_at: endsAt,
    notes,
    reminder_minutes: reminder,
  }
}

realtorCalendarRouter.get('/realtor/calendar', async (c) => {
  const userId = c.get('userId')
  const [deadlines, events] = await Promise.all([
    listRealtorCalendarDeadlines(c.env.DB, userId),
    listRealtorEvents(c.env.DB, userId),
  ])
  return c.json({
    deadlines: deadlines.map((d: any) => ({ ...d, is_done: !!d.is_done })),
    events,
  })
})

realtorCalendarRouter.post('/realtor/events', async (c) => {
  const body = await c.req.json().catch(() => null)
  const ev = cleanEvent(body)
  if (!ev) return c.json({ error: 'Please check the event details and try again.' }, 400)
  const id = await createRealtorEvent(c.env.DB, c.get('userId'), ev)
  return c.json({ id }, 201)
})

async function ownEvent(c: any) {
  const ev = await getRealtorEvent(c.env.DB, c.req.param('id'))
  if (!ev || ev.realtor_id !== c.get('userId')) return null
  return ev
}

realtorCalendarRouter.patch('/realtor/events/:id', async (c) => {
  const existing = await ownEvent(c)
  if (!existing) return c.json({ error: 'Event not found.' }, 404)
  const body = await c.req.json().catch(() => null)
  const ev = cleanEvent(body)
  if (!ev) return c.json({ error: 'Please check the event details and try again.' }, 400)
  await updateRealtorEvent(c.env.DB, existing.id, ev)
  return c.json({ ok: true })
})

realtorCalendarRouter.delete('/realtor/events/:id', async (c) => {
  const existing = await ownEvent(c)
  if (!existing) return c.json({ error: 'Event not found.' }, 404)
  await deleteRealtorEvent(c.env.DB, existing.id)
  return c.json({ ok: true })
})
