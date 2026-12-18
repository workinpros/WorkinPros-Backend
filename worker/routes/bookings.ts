// Module 6 — Bookings & scheduling. Mounted at /api root (owns /bookings and /pro/availability).

import { Hono } from 'hono'
import type { Env, Vars, BookingRow } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireProSignupPayment } from '../middleware/requireSubscription'
import { createNotification } from '../services/notify'
import { log } from '../services/log'
import {
  getBookingById, listBookingsForUser, listBookingsPage, nowIso,
  getProAvailability, setProAvailability, reopenProjectAfterCancel,
  completeJunkItTx, cancelJunkItTx, listJunkItStakeholderProIds,
} from '../db/queries'
import { BOOKING_PAGE_MAX, decodeBookingCursor, parseBookingPageLimit } from '../services/bookingPages'

export const bookingsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
// Scoped guards (see quotes.ts note on shared root mounts).
bookingsRouter.use('/bookings', sessionGuard)
bookingsRouter.use('/bookings/*', sessionGuard)
bookingsRouter.use('/pro/*', sessionGuard)

function isParty(c: any, b: BookingRow): boolean {
  return b.homeowner_id === c.get('userId') || b.pro_id === c.get('userId')
}
function otherParty(c: any, b: BookingRow): string {
  return b.homeowner_id === c.get('userId') ? b.pro_id : b.homeowner_id
}

// GET /api/bookings — caller's bookings (role-shaped).
// No query: the original { bookings } page of 200, oldest dated rows first.
// ?limit=1..200 and optional ?cursor= follow the same order with an id tie-breaker.
// A paginated response always includes `next`: a cursor, or null when the page is complete.
// The no-query response does not include `next`.
bookingsRouter.get('/bookings', requireProSignupPayment, async (c) => {
  const params = new URL(c.req.url).searchParams
  const hasCursor = params.has('cursor')
  const hasLimit = params.has('limit')
  if (!hasCursor && !hasLimit) {
    const rows = await listBookingsForUser(c.env.DB, c.get('userId'), c.get('role'))
    return c.json({ bookings: rows })
  }
  const limit = hasLimit ? parseBookingPageLimit(params.get('limit')) : BOOKING_PAGE_MAX
  if (limit == null) return c.json({ error: 'Invalid limit.' }, 400)
  const cursor = hasCursor ? decodeBookingCursor(params.get('cursor') ?? '') : null
  if (hasCursor && !cursor) return c.json({ error: 'Invalid cursor.' }, 400)
  const page = await listBookingsPage(c.env.DB, c.get('userId'), c.get('role'), limit, cursor)
  return c.json({ bookings: page.rows, next: page.next })
})

// GET /api/pro/availability — read slots.
bookingsRouter.get('/pro/availability', requireProSignupPayment, requireRole('pro'), async (c) => {
  const row = await getProAvailability(c.env.DB, c.get('userId'))
  let slots: unknown = {}
  if (row?.slots) { try { slots = JSON.parse(row.slots) } catch { slots = {} } }
  return c.json({ availability: slots })
})

// PUT /api/pro/availability — set slots.
bookingsRouter.put('/pro/availability', requireProSignupPayment, requireRole('pro'), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  await setProAvailability(c.env.DB, c.get('userId'), b.slots ?? b ?? {})
  return c.json({ ok: true })
})

// GET /api/bookings/:id — detail (party only).
bookingsRouter.get('/bookings/:id', requireProSignupPayment, async (c) => {
  const b = await getBookingById(c.env.DB, c.req.param('id'))
  if (!b) return c.json({ error: 'Not found' }, 404)
  if (!isParty(c, b) && c.get('role') !== 'admin') return c.json({ error: 'Forbidden' }, 403)
  return c.json({ booking: b })
})

// GET /api/bookings/:id/payment — WorkinPros does not verify off-platform job money.
// Never report "paid" from chat_payments (pair-level honor-system was a false signal).
bookingsRouter.get('/bookings/:id/payment', requireProSignupPayment, async (c) => {
  const b = await getBookingById(c.env.DB, c.req.param('id'))
  if (!b) return c.json({ error: 'Not found' }, 404)
  if (!isParty(c, b) && c.get('role') !== 'admin') return c.json({ error: 'Forbidden' }, 403)
  return c.json({
    payment: null,
    paid: false,
    chat_paid: false,
    escrow_available: false,
    settle_in_messages: true,
    live: false,
  })
})

// POST /api/bookings/:id/pay — retired. Job money is not charged through WorkinPros.
bookingsRouter.post('/bookings/:id/pay', requireRole('homeowner', 'realtor'), async (c) => {
  return c.json({
    error: 'WorkinPros does not process job payments. Pay your pro in Messages using their linked Venmo, Zelle, Cash App, PayPal, or Apple Pay.',
  }, 410)
})

// POST /api/bookings/:id/pay/confirm — retired.
bookingsRouter.post('/bookings/:id/pay/confirm', requireRole('homeowner', 'realtor'), async (c) => {
  return c.json({ error: 'Job payments are arranged in Messages — WorkinPros does not charge job money.' }, 410)
})

// PATCH /api/bookings/:id/reschedule — change time.
bookingsRouter.patch('/bookings/:id/reschedule', requireProSignupPayment, async (c) => {
  return c.json({
    error: 'Rescheduling requires approval in Messages',
  }, 409)
})

// POST /api/bookings/:id/pay-offline — retired (no platform escrow).
bookingsRouter.post('/bookings/:id/pay-offline', requireRole('homeowner', 'realtor'), async (c) => {
  return c.json({
    error: 'Mark payment in Messages instead — WorkinPros does not track escrow or offline job charges.',
  }, 410)
})

// POST /api/bookings/:id/start — mark in-progress. Payment is arranged between the
// parties in Messages, so nothing gates the start of work.
bookingsRouter.post('/bookings/:id/start', requireProSignupPayment, async (c) => {
  const b = await getBookingById(c.env.DB, c.req.param('id'))
  if (!b) return c.json({ error: 'Not found' }, 404)
  if (!isParty(c, b)) return c.json({ error: 'Forbidden' }, 403)
  if (b.status !== 'confirmed') return c.json({ error: 'Booking is not confirmed' }, 409)
  const started = await c.env.DB.prepare(
    `UPDATE bookings SET status = 'in_progress', updated_at = ?
     WHERE id = ? AND status = 'confirmed' AND (homeowner_id = ? OR pro_id = ?)`,
  ).bind(nowIso(), b.id, c.get('userId'), c.get('userId')).run()
  if ((started.meta?.changes ?? 0) === 0) return c.json({ error: 'Booking is not confirmed' }, 409)
  return c.json({ ok: true })
})

// POST /api/bookings/:id/finish — the pro marks their work finished. The booking
// stays in_progress; the property owner is notified and must confirm via /complete.
bookingsRouter.post('/bookings/:id/finish', requireProSignupPayment, requireRole('pro'), async (c) => {
  const b = await getBookingById(c.env.DB, c.req.param('id'))
  if (!b) return c.json({ error: 'Not found' }, 404)
  if (b.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (b.status === 'completed' || b.status === 'cancelled') {
    return c.json({ error: 'Booking is already finished' }, 409)
  }
  if (b.pro_marked_done_at) return c.json({ ok: true }) // idempotent
  const finished = await c.env.DB.prepare(
    `UPDATE bookings SET status = 'in_progress', pro_marked_done_at = ?, updated_at = ?
     WHERE id = ? AND pro_id = ? AND pro_marked_done_at IS NULL
       AND status IN ('confirmed', 'in_progress')`,
  ).bind(nowIso(), nowIso(), b.id, c.get('userId')).run()
  if ((finished.meta?.changes ?? 0) === 0) {
    const again = await getBookingById(c.env.DB, b.id)
    if (again?.pro_marked_done_at && again.status !== 'completed' && again.status !== 'cancelled') {
      return c.json({ ok: true })
    }
    return c.json({ error: 'Booking is already finished' }, 409)
  }
  await createNotification(c.env, b.homeowner_id, 'job_marked_finished', {
    booking_id: b.id,
    project_id: b.project_id || undefined,
  })
  return c.json({ ok: true })
})

// POST /api/bookings/:id/complete — the property owner confirms the job is finished →
// opens the two-way review window. Only the property owner (or admin) can confirm.
bookingsRouter.post('/bookings/:id/complete', async (c) => {
  const b = await getBookingById(c.env.DB, c.req.param('id'))
  if (!b) return c.json({ error: 'Not found' }, 404)
  if (!isParty(c, b)) return c.json({ error: 'Forbidden' }, 403)
  if (c.get('role') === 'pro') {
    return c.json({ error: 'Only the property owner can confirm the job is finished. Use Finish job to mark your work done.' }, 403)
  }
  if (b.status === 'completed' || b.status === 'cancelled') {
    return c.json({ error: 'Booking is already finished' }, 409)
  }
  // The property owner can only close the job AFTER the pro has marked their work finished —
  // prevents accidentally completing (and locking) a job that hasn't been done yet.
  if (!b.pro_marked_done_at && c.get('role') !== 'admin') {
    return c.json({ error: "Your pro hasn't marked this job finished yet. You can confirm and close it once they do." }, 409)
  }
  // No escrow: payment is settled between the parties in Messages.
  const done = await c.env.DB.prepare(
    `UPDATE bookings SET status = 'completed', completed_at = ?, updated_at = ?
     WHERE id = ? AND status IN ('confirmed', 'in_progress')
       AND (homeowner_id = ? OR ? = 'admin')`,
  ).bind(nowIso(), nowIso(), b.id, c.get('userId'), c.get('role')).run()
  if ((done.meta?.changes ?? 0) === 0) {
    return c.json({ error: 'Booking is already finished' }, 409)
  }
  // Mark the source project completed too (quote-sourced bookings).
  if (b.project_id) {
    await c.env.DB.prepare(
      `UPDATE projects SET status = 'completed', updated_at = ?
       WHERE id = ? AND status NOT IN ('cancelled', 'closed')`,
    ).bind(nowIso(), b.project_id).run()
  }
  // A Junk It booking completing closes its request too, so the Junk It
  // screens and the booking agree the job is done.
  if (b.source_type === 'junk_it' && b.junk_it_id) {
    const doneJunk = await completeJunkItTx(c.env.DB, b.junk_it_id, b.homeowner_id)
    if (doneJunk) {
      await createNotification(c.env, b.pro_id, 'junk_it_completed', { junk_it_id: b.junk_it_id })
    }
  }
  // Review prompts for both parties (review submission lands in module 7 / Step 3).
  const reviewPayload = { booking_id: b.id, project_id: b.project_id || undefined }
  await createNotification(c.env, b.homeowner_id, 'review_request', reviewPayload)
  await createNotification(c.env, b.pro_id, 'review_request', reviewPayload)
  log.info('analytics.event', {
    event: 'booking_completed',
    booking_id: b.id,
    project_id: b.project_id || undefined,
  })
  return c.json({ ok: true })
})

// POST /api/bookings/:id/cancel — cancel with reason.
bookingsRouter.post('/bookings/:id/cancel', requireProSignupPayment, async (c) => {
  const b = await getBookingById(c.env.DB, c.req.param('id'))
  if (!b) return c.json({ error: 'Not found' }, 404)
  if (!isParty(c, b)) return c.json({ error: 'Forbidden' }, 403)
  if (b.status === 'completed' || b.status === 'cancelled') {
    return c.json({ error: 'Booking is already finished' }, 409)
  }
  const { reason } = await c.req.json().catch(() => ({})) as any
  const cancelled = await c.env.DB.prepare(
    `UPDATE bookings SET status = 'cancelled', cancel_reason = ?, updated_at = ?
     WHERE id = ? AND status IN ('confirmed', 'in_progress')
       AND (homeowner_id = ? OR pro_id = ?)`,
  ).bind(reason ? String(reason) : null, nowIso(), b.id, c.get('userId'), c.get('userId')).run()
  if ((cancelled.meta?.changes ?? 0) === 0) {
    return c.json({ error: 'Booking is already finished' }, 409)
  }

  await createNotification(c.env, otherParty(c, b), 'booking_cancelled', { booking_id: b.id, reason })

  const proCancelled = c.get('userId') === b.pro_id

  // p406: a cancelled historical Quick Job booking does NOT reopen
  // the job -- Quick Jobs are retired, so there is no board to go
  // back on and nobody is notified to bid. The booking above still
  // cancels, the other party is still told, and the job and bid rows
  // stay as history. Admin can still cancel the job itself.

  // A cancelled quote booking reopens the project — otherwise it sits stuck in 'booked'
  // with no active booking and no way for pros to quote again.
  if (b.source_type === 'quote' && b.project_id && b.source_id) {
    const revived = await reopenProjectAfterCancel(c.env.DB, b.project_id, b.source_id, proCancelled)
    // p449 (audit C36/149): revived pros hear the project is open again.
    for (const proId of revived) {
      if (proId === c.get('userId')) continue
      await createNotification(c.env, proId, 'project_reopened', { project_id: b.project_id })
    }
  }
  // p449 (audit C5/115): a Junk It booking cancel runs the ONE Junk It
  // cancel path, so the request cancels with its booking instead of
  // staying 'accepted' forever with the address revealed.
  if (b.source_type === 'junk_it' && b.junk_it_id) {
    const cancelledReq = await cancelJunkItTx(c.env.DB, b.junk_it_id, c.get('userId'))
    if (cancelledReq) {
      const stakeholders = await listJunkItStakeholderProIds(c.env.DB, b.junk_it_id)
      for (const proId of stakeholders) {
        if (proId === c.get('userId')) continue
        await createNotification(c.env, proId, 'junk_it_cancelled', { junk_it_id: b.junk_it_id })
      }
    }
  }
  return c.json({ ok: true })
})

// Payment claims retired — WorkinPros never holds job funds.
bookingsRouter.get('/bookings/:id/claim', async (c) => {
  return c.json({ error: 'Payment claims are not used — WorkinPros does not hold job money.' }, 410)
})
bookingsRouter.post('/bookings/:id/claim', async (c) => {
  return c.json({ error: 'Payment claims are not used — WorkinPros does not hold job money.' }, 410)
})
