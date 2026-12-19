// Module 8 — Messaging (1:1, project/booking-scoped, attachments, polling). Mounted at /api root.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireActiveSubscription, requireProSignupPayment } from '../middleware/requireSubscription'
import { rateLimit } from '../middleware/rateLimit'
import { createNotification, notifyInBackground } from '../services/notify'
import { storeFile } from '../services/storage'
import {
  findOrCreateConversation, getConversation, isConversationParty, listConversations,
  listMessages, insertMessage, markConversationRead, getUserById, recordMedia,
  getConversationPeerCard, canStartConversation, markRealtorLeadsResponded, resolveConversationContext, getBookingById,
} from '../db/queries'
import {
  isBlockedEitherDirection, listBlockedUsers, blockUser, unblockUser,
} from '../services/blocks'


export const messagesRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
// Lapsed pro/realtor subscriptions can read threads but not start/send (property owners unaffected).
// A new Pro who still owes signup payment cannot read either — same check as the marketplace gate.
messagesRouter.use('/conversations', sessionGuard)
messagesRouter.use('/conversations/*', sessionGuard)
messagesRouter.use('/blocks', sessionGuard)
messagesRouter.use('/blocks/*', sessionGuard)

// ── Block a user (Dec 16 2026, audit P0-5) ─────────────────────────────────
// GET    /api/blocks            -> { blocks: [{ user_id, full_name, role, avatar_key, created_at }] }
// POST   /api/blocks { user_id } -> { ok: true, blocked: true, user_id } (idempotent)
// DELETE /api/blocks/:user_id    -> { ok: true, blocked: false, user_id } (idempotent)
// Either direction stops new conversations, message sends, appointment
// proposals, quotes and Junk It bids/interests (403, code 'blocked').
// History stays readable and reports stay allowed. Only the blocker can
// unblock; the list never shows who blocked you. Blocking needs no
// subscription — safety is not a paid feature.

messagesRouter.get('/blocks', async (c) => {
  return c.json({ blocks: await listBlockedUsers(c.env.DB, c.get('userId')) })
})

messagesRouter.post('/blocks', rateLimit({ max: 30, windowMs: 60_000, key: 'block-create' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const other = String(b.user_id ?? '').trim()
  if (!other) return c.json({ error: 'user_id required' }, 400)
  if (other === c.get('userId')) return c.json({ error: 'You cannot block yourself.' }, 400)
  const target = await getUserById(c.env.DB, other)
  if (!target) return c.json({ error: 'User not found' }, 404)
  if (target.role === 'admin') return c.json({ error: 'WorkinPros staff cannot be blocked.' }, 403)
  await blockUser(c.env.DB, c.get('userId'), other)
  return c.json({ ok: true, blocked: true, user_id: other })
})

messagesRouter.delete('/blocks/:user_id', async (c) => {
  const other = c.req.param('user_id')
  await unblockUser(c.env.DB, c.get('userId'), other)
  return c.json({ ok: true, blocked: false, user_id: other })
})

/** 403 payload when a block stands between the pair, else null. */
async function blockedDenied(db: D1Database, a: string, b: string) {
  return (await isBlockedEitherDirection(db, a, b))
    ? { error: 'You cannot contact this person.', code: 'blocked' }
    : null
}
messagesRouter.post('/conversations', requireActiveSubscription)
messagesRouter.post('/conversations/:id/messages', requireActiveSubscription)


// POST /api/conversations/:id/appointment-proposals
// Creates a pending proposal. Does not update a booking or calendar.
messagesRouter.post('/conversations/:id/appointment-proposals', requireActiveSubscription, async (c) => {
  const conv = await getConversation(c.env.DB, c.req.param('id'))
  if (!conv) return c.json({ error: 'Conversation not found' }, 404)

  const userId = c.get('userId')
  if (!isConversationParty(conv, userId)) return c.json({ error: 'Forbidden' }, 403)
  const proposalBlocked = await blockedDenied(
    c.env.DB, conv.participant_a, conv.participant_b)
  if (proposalBlocked) return c.json(proposalBlocked, 403)

  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const startsAt = body.starts_at
  const endsAt = body.ends_at

  const validTimestamp = (value: unknown): value is string =>
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)

  if (!validTimestamp(startsAt) || !validTimestamp(endsAt)) {
    return c.json({ error: 'Valid start and end times with timezones are required' }, 400)
  }

  const start = Date.parse(startsAt)
  const end = Date.parse(endsAt)

  if (!Number.isFinite(start) || !Number.isFinite(end) ||
      start <= Date.now() || end <= start || end - start > 24 * 60 * 60 * 1000) {
    return c.json({ error: 'Invalid appointment time range' }, 400)
  }

  // Step 9 (Q4): a retried create carries the same client_id and returns
  // the proposal it already made — no supersede churn, no second notify.
  const clientId = typeof body.client_id === 'string' && body.client_id ? body.client_id : null
  if (clientId) {
    const existingProposal = await c.env.DB.prepare(
      `SELECT id, status FROM appointment_proposals
       WHERE conversation_id = ? AND proposed_by = ? AND client_id = ?`
    ).bind(conv.id, userId, clientId).first<{ id: string; status: string }>()
    if (existingProposal) {
      return c.json({ ok: true, proposal_id: existingProposal.id, status: existingProposal.status, deduped: true }, 200)
    }
  }

  // Step 7 (CC-08): the stored context can lag the pair's real booking —
  // it may be missing entirely, or point at a FINISHED booking while a
  // live one exists (the CC-07 repeat-customer trap). Resolve the pair's
  // latest ACTIVE booking — the same rule the inbox list uses — whenever
  // the stored one isn't usable, so a proposal on a booked job carries
  // the booking and can be accepted. The 409 remains only when there is
  // genuinely no active booking.
  const resolveActiveBookingId = async (): Promise<string | null> => {
    const active = await c.env.DB.prepare(
      `SELECT id FROM bookings
       WHERE ((homeowner_id = ? AND pro_id = ?) OR (homeowner_id = ? AND pro_id = ?))
         AND status IN ('confirmed', 'in_progress')
       ORDER BY created_at DESC LIMIT 1`
    ).bind(conv.participant_a, conv.participant_b, conv.participant_b, conv.participant_a)
      .first<{ id: string }>()
    return active?.id ?? null
  }

  let bookingId: string | null = conv.booking_id

  if (bookingId) {
    const booking = await getBookingById(c.env.DB, bookingId)
    if (!booking ||
        booking.status === 'completed' ||
        booking.status === 'cancelled' ||
        ![conv.participant_a, conv.participant_b].includes(booking.homeowner_id) ||
        ![conv.participant_a, conv.participant_b].includes(booking.pro_id)) {
      bookingId = await resolveActiveBookingId()
      if (!bookingId) {
        return c.json({ error: 'No active booking for this conversation' }, 409)
      }
    }
  } else {
    bookingId = await resolveActiveBookingId()
  }

  const recipientId = conv.participant_a === userId
    ? conv.participant_b : conv.participant_a

  const proposalId = crypto.randomUUID()
  const startsIso = new Date(start).toISOString()
  const endsIso = new Date(end).toISOString()

  // Step 7 (CC-08): one pending proposal per sender per booking scope —
  // a fresh proposal supersedes the sender's older pending one in the
  // same scope, atomically with the insert (never two live offers from
  // the same person for the same job).
  const supersede = bookingId
    ? c.env.DB.prepare(
      `UPDATE appointment_proposals
       SET status = 'superseded', responded_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE conversation_id = ? AND proposed_by = ? AND status = 'pending' AND booking_id = ?`
    ).bind(conv.id, userId, bookingId)
    : c.env.DB.prepare(
      `UPDATE appointment_proposals
       SET status = 'superseded', responded_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE conversation_id = ? AND proposed_by = ? AND status = 'pending' AND booking_id IS NULL`
    ).bind(conv.id, userId)
  await c.env.DB.batch([
    supersede,
    c.env.DB.prepare(
      `INSERT INTO appointment_proposals
        (id, conversation_id, booking_id, proposed_by, proposed_to, starts_at, ends_at, client_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(proposalId, conv.id, bookingId, userId, recipientId, startsIso, endsIso, clientId),
  ])

  notifyInBackground(c, createNotification(c.env, recipientId, 'appointment_proposed', {
    conversation_id: conv.id, proposal_id: proposalId, starts_at: startsIso,
  }))

  return c.json({ ok: true, proposal_id: proposalId, status: 'pending' }, 201)
})



// GET appointment proposals for this conversation.
messagesRouter.get('/conversations/:id/appointment-proposals', requireProSignupPayment, async (c) => {
  const conv = await getConversation(c.env.DB, c.req.param('id'))
  if (!conv) return c.json({ error: 'Conversation not found' }, 404)
  if (!isConversationParty(conv, c.get('userId'))) return c.json({ error: 'Forbidden' }, 403)

  // Step 7 (CC-08): read the NEWEST page (this was the WP-001 oldest-
  // page pattern: past 100 proposals the newest silently vanished),
  // then present it oldest-to-newest exactly as before.
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM appointment_proposals
     WHERE conversation_id = ?
     ORDER BY created_at DESC, rowid DESC LIMIT 100`
  ).bind(conv.id).all()

  return c.json({ proposals: (results ?? []).slice().reverse() })
})

// Accept an appointment proposal.
messagesRouter.post('/conversations/:id/appointment-proposals/:proposalId/accept',
  requireProSignupPayment, rateLimit({ max: 30, windowMs: 60_000, key: 'appt-accept', perAccount: true }), async (c) => {
    const conv = await getConversation(c.env.DB, c.req.param('id'))
    if (!conv) return c.json({ error: 'Conversation not found' }, 404)

    const userId = c.get('userId')
    if (!isConversationParty(conv, userId)) return c.json({ error: 'Forbidden' }, 403)

    const proposal = await c.env.DB.prepare(
      `SELECT * FROM appointment_proposals
       WHERE id = ? AND conversation_id = ?`
    ).bind(c.req.param('proposalId'), conv.id).first<{
      id: string
      booking_id: string | null
      proposed_by: string
      proposed_to: string
      starts_at: string
      status: string
    }>()

    if (!proposal) return c.json({ error: 'Proposal not found' }, 404)
    if (proposal.proposed_to !== userId) return c.json({ error: 'Forbidden' }, 403)
    if (proposal.status !== 'pending') return c.json({ error: 'Proposal no longer pending' }, 409)

    // p454 (audit 151): accepting is contact too -- a block either way
    // closes this door, exactly like propose and counter already do.
    const acceptBlocked = await blockedDenied(
      c.env.DB, conv.participant_a, conv.participant_b)
    if (acceptBlocked) return c.json(acceptBlocked, 403)

    // p454 (audit 152): a proposal whose time has already passed can no
    // longer be accepted into a live booking's calendar slot.
    if (Date.parse(proposal.starts_at) <= Date.now()) {
      return c.json({ error: 'That time has already passed. Ask for a new time instead.' }, 409)
    }

    if (!proposal.booking_id) {
      // The proposal was sent before the job was booked (allowed — Gabriel,
      // Nov 24). If the pair has an active booking by now, link it and
      // proceed: the time becomes acceptable the moment the job is booked.
      const active = await c.env.DB.prepare(
        `SELECT id FROM bookings
         WHERE ((homeowner_id = ? AND pro_id = ?) OR (homeowner_id = ? AND pro_id = ?))
           AND status IN ('confirmed', 'in_progress')
         ORDER BY created_at DESC LIMIT 1`
      ).bind(conv.participant_a, conv.participant_b, conv.participant_b, conv.participant_a)
        .first<{ id: string }>()
      if (!active) {
        return c.json({ error: 'A confirmed booking is required before adding this appointment to calendars' }, 409)
      }
      await c.env.DB.prepare('UPDATE appointment_proposals SET booking_id = ? WHERE id = ?')
        .bind(active.id, proposal.id).run()
      proposal.booking_id = active.id
    }

    const booking = await getBookingById(c.env.DB, proposal.booking_id)
    if (!booking || !['confirmed', 'in_progress'].includes(booking.status) ||
        ![conv.participant_a, conv.participant_b].includes(booking.homeowner_id) ||
        ![conv.participant_a, conv.participant_b].includes(booking.pro_id)) {
      return c.json({ error: 'Booking is no longer active' }, 409)
    }

    // Use a conditional booking update to reject stale proposals.
    // The proposal and booking must be changed together.
    const now = new Date().toISOString()
    // One conditional update; SQLite triggers handle the booking atomically.
    const result = await c.env.DB.prepare(
      `UPDATE appointment_proposals
       SET status = 'accepted',
           responded_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ?
         AND conversation_id = ?
         AND proposed_to = ?
         AND status = 'pending'
         AND booking_id IS NOT NULL`
    ).bind(proposal.id, conv.id, userId).run()

    // Success is NOT "exactly one row changed": the accept triggers
    // (trg_appointment_accept_before/after, migration 0066) also write —
    // they stamp the booking and supersede sibling proposals — and some
    // D1 runtimes count those trigger writes in meta.changes, so a
    // landed accept can report 2+ changes. The reliable signals are:
    // zero changes means the conditional update matched nothing (the
    // proposal was no longer pending for this user), and the re-read
    // row must now be 'accepted'.
    if ((result.meta?.changes ?? 0) === 0) {
      return c.json({ error: 'Proposal is no longer available' }, 409)
    }
    const afterAccept = await c.env.DB.prepare(
      'SELECT status FROM appointment_proposals WHERE id = ?'
    ).bind(proposal.id).first<{ status: string }>()
    if (!afterAccept || afterAccept.status !== 'accepted') {
      return c.json({ error: 'Proposal is no longer available' }, 409)
    }

    notifyInBackground(c, createNotification(c.env, proposal.proposed_by, 'appointment_accepted', {
      conversation_id: conv.id, proposal_id: proposal.id, starts_at: proposal.starts_at,
    }))

    return c.json({ ok: true, status: 'accepted', scheduled_at: proposal.starts_at })
  }
)

// Suggest another time by creating a counteroffer.
messagesRouter.post('/conversations/:id/appointment-proposals/:proposalId/counter',
  requireActiveSubscription, async (c) => {
    const conv = await getConversation(c.env.DB, c.req.param('id'))
    if (!conv) return c.json({ error: 'Conversation not found' }, 404)

    const userId = c.get('userId')
    if (!isConversationParty(conv, userId)) return c.json({ error: 'Forbidden' }, 403)
    const counterBlocked = await blockedDenied(
      c.env.DB, conv.participant_a, conv.participant_b)
    if (counterBlocked) return c.json(counterBlocked, 403)

    const original = await c.env.DB.prepare(
      `SELECT * FROM appointment_proposals
       WHERE id = ? AND conversation_id = ?`
    ).bind(c.req.param('proposalId'), conv.id).first<{
      id: string
      booking_id: string | null
      proposed_by: string
      proposed_to: string
      status: string
    }>()

    if (!original) return c.json({ error: 'Proposal not found' }, 404)
    if (original.proposed_to !== userId) return c.json({ error: 'Forbidden' }, 403)

    // Step 9 (Q4): a retried counter returns the counter-proposal it
    // already made. This runs BEFORE the pending check below: a
    // successful first counter superseded the original, so a retry
    // whose response was lost would otherwise 409 even though its
    // proposal exists. (Hono caches the parsed body; the handler's
    // own c.req.json() below still returns it.)
    const counterBody = await c.req.json().catch(() => ({})) as Record<string, unknown>
    const clientId = typeof counterBody.client_id === 'string' && counterBody.client_id ? counterBody.client_id : null
    if (clientId) {
      const existingCounter = await c.env.DB.prepare(
        `SELECT id, status FROM appointment_proposals
         WHERE conversation_id = ? AND proposed_by = ? AND client_id = ?`
      ).bind(conv.id, userId, clientId).first<{ id: string; status: string }>()
      if (existingCounter) {
        return c.json({ ok: true, proposal_id: existingCounter.id, status: existingCounter.status, deduped: true }, 200)
      }
    }

    if (original.status !== 'pending') return c.json({ error: 'Proposal no longer pending' }, 409)

    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
    if (typeof body.starts_at !== 'string' || typeof body.ends_at !== 'string' ||
        !/(Z|[+-]\d{2}:\d{2})$/.test(body.starts_at) ||
        !/(Z|[+-]\d{2}:\d{2})$/.test(body.ends_at)) {
      return c.json({ error: 'Valid timezone-aware times required' }, 400)
    }

    const start = Date.parse(body.starts_at)
    const end = Date.parse(body.ends_at)
    if (!Number.isFinite(start) || !Number.isFinite(end) ||
        start <= Date.now() || end <= start || end - start > 86400000) {
      return c.json({ error: 'Invalid appointment time range' }, 400)
    }

    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    // #165: the old batch compared change counts AFTER a guarded
    // insert whose EXISTS check ("the original is superseded") was
    // also true when a RACING counter had done the superseding — so
    // the loser was told it failed while its counter sat pending.
    // Now: the insert fires only while the original is still
    // pending; the flip follows; if the flip lost the race, the
    // just-inserted row is deleted again before answering, so a
    // failed answer never leaves a counter behind.
    const startsIso = new Date(start).toISOString()
    const endsIso = new Date(end).toISOString()
    const inserted = await c.env.DB.prepare(
      `INSERT INTO appointment_proposals
         (id, conversation_id, booking_id, proposed_by, proposed_to, starts_at, ends_at, status, client_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?
       WHERE EXISTS (
         SELECT 1 FROM appointment_proposals
         WHERE id = ? AND status = 'pending' AND proposed_to = ?
       )`
    ).bind(
      id, conv.id, original.booking_id, userId, original.proposed_by,
      startsIso, endsIso, clientId, original.id, userId,
    ).run()
    if ((inserted?.meta?.changes ?? 0) !== 1) {
      return c.json({ error: 'Counteroffer could not be created' }, 409)
    }
    const flipped = await c.env.DB.prepare(
      `UPDATE appointment_proposals
       SET status = 'superseded', responded_at = ?
       WHERE id = ? AND status = 'pending' AND proposed_to = ?`
    ).bind(now, original.id, userId).run()
    if ((flipped?.meta?.changes ?? 0) !== 1) {
      await c.env.DB.prepare(
        `DELETE FROM appointment_proposals WHERE id = ?`
      ).bind(id).run()
      return c.json({ error: 'Counteroffer could not be created' }, 409)
    }

    notifyInBackground(c, createNotification(c.env, original.proposed_by, 'appointment_countered', {
      conversation_id: conv.id, proposal_id: id, starts_at: new Date(start).toISOString(),
    }))

    return c.json({ ok: true, proposal_id: id, status: 'pending' }, 201)
  }
)

// GET /api/conversations — threads + unread counts.
messagesRouter.get('/conversations', requireProSignupPayment, async (c) => {
  // #158: the inbox pages — older threads stay reachable past the
  // first 100 (clients pass ?limit=&offset=; defaults keep the old
  // first-page behavior).
  const limit = Number(c.req.query('limit') ?? '') || undefined
  const offset = Number(c.req.query('offset') ?? '') || undefined
  const rows = await listConversations(c.env.DB, c.get('userId'), { limit, offset })
  return c.json({ conversations: rows })
})

// POST /api/conversations — start (or find) a thread with another user.
messagesRouter.post('/conversations', rateLimit({ max: 30, windowMs: 60_000, key: 'conv-create' }), async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  const other = String(b.user_id ?? b.with ?? '')
  if (!other || other === c.get('userId')) return c.json({ error: 'Invalid recipient' }, 400)
  const recipient = await getUserById(c.env.DB, other)
  // Banned/removed accounts can't receive new conversations.
  if (!recipient || recipient.status !== 'active') return c.json({ error: 'Recipient not found' }, 404)
  const createBlocked = await blockedDenied(c.env.DB, c.get('userId'), other)
  if (createBlocked) return c.json(createBlocked, 403)
  const allowed = await canStartConversation(
    c.env.DB, c.get('userId'), c.get('role'), other, recipient.role,
  )
  if (!allowed) {
    return c.json({
      error: recipient.role === 'realtor'
        ? 'Send a request first — once the realtor accepts, you can message them here.'
        : 'You can only message someone you have a job relationship with.',
    }, 403)
  }
  const context = await resolveConversationContext(
    c.env.DB, c.get('userId'), other,
    b.project_id ? String(b.project_id) : null, b.booking_id ? String(b.booking_id) : null,
  )
  if ('error' in context) return c.json({ error: context.error }, context.status)
  const id = await findOrCreateConversation(
    c.env.DB, c.get('userId'), other, context.projectId, context.bookingId,
  )
  return c.json({ conversation_id: id }, 201)
})

// GET /api/conversations/:id/peer — the other participant's contact card (party only).
messagesRouter.get('/conversations/:id/peer', requireProSignupPayment, async (c) => {
  const conv = await getConversation(c.env.DB, c.req.param('id'))
  if (!conv) return c.json({ error: 'Not found' }, 404)
  if (!isConversationParty(conv, c.get('userId'))) return c.json({ error: 'Forbidden' }, 403)
  const card = await getConversationPeerCard(c.env.DB, conv, c.get('userId'))
  if (!card) return c.json({ error: 'Not found' }, 404)
  // A block hides the contact door too: name and history stay so the
  // thread still makes sense, email/phone/address do not.
  if (await isBlockedEitherDirection(c.env.DB, conv.participant_a, conv.participant_b)) {
    card.user.email = null
    card.user.phone = null
    card.user.address = null
    // p454 (audit 150): the attached booking carried the job address
    // and notes (the project description) past the block. Strip both;
    // the booking's existence, status and times stay so the thread
    // still makes sense.
    if ((card as any).booking) {
      ;(card as any).booking.address = null
      ;(card as any).booking.notes = null
    }
    return c.json({ ...card, blocked: true })
  }
  return c.json({ ...card, blocked: false })
})

// GET /api/conversations/:id/messages — paginated history (party only).
messagesRouter.get('/conversations/:id/messages', requireProSignupPayment, async (c) => {
  const conv = await getConversation(c.env.DB, c.req.param('id'))
  if (!conv) return c.json({ error: 'Not found' }, 404)
  if (!isConversationParty(conv, c.get('userId'))) return c.json({ error: 'Forbidden' }, 403)
  const q = c.req.query()
  const page = await listMessages(c.env.DB, conv.id, {
    limit: q.limit ? Number(q.limit) : undefined,
    before: q.before || null,
    after: q.after || null,
  })
  return c.json({ messages: page.messages, me: c.get('userId'), has_more: page.hasMore })
})

// POST /api/conversations/:id/messages — send (text and/or attachment). Accepts JSON or multipart.
messagesRouter.post('/conversations/:id/messages', rateLimit({ max: 60, windowMs: 60_000, key: 'msg-send', perAccount: true }), async (c) => {
  const conv = await getConversation(c.env.DB, c.req.param('id'))
  if (!conv) return c.json({ error: 'Not found' }, 404)
  if (!isConversationParty(conv, c.get('userId'))) return c.json({ error: 'Forbidden' }, 403)
  // Block check before parsing or uploading anything.
  const sendBlocked = await blockedDenied(c.env.DB, conv.participant_a, conv.participant_b)
  if (sendBlocked) return c.json(sendBlocked, 403)

  let body = ''
  let clientId: string | null = null
  let attachmentKey: string | undefined
  let attachmentMime: string | undefined
  let attachmentName: string | undefined

  const senderId = c.get('userId')
  // Step 9 (Q4): idempotent sends. The app generates a client_id for each
  // send intent and reuses it on retry; a repeat of (conversation, sender,
  // client_id) returns the original row — no second upload, insert or
  // notification. The lookup runs BEFORE storeFile so a retried photo
  // never uploads twice.
  const findByClientId = async () => {
    if (!clientId) return null
    return c.env.DB.prepare(
      'SELECT * FROM messages WHERE conversation_id = ? AND sender_id = ? AND client_id = ?',
    ).bind(conv.id, senderId, clientId).first<any>()
  }

  const ct = c.req.header('Content-Type') ?? ''
  if (ct.includes('multipart/form-data')) {
    const form = await c.req.formData()
    body = String(form.get('body') ?? '')
    const cidField = form.get('client_id')
    if (typeof cidField === 'string' && cidField) clientId = cidField
    const dupe = await findByClientId()
    if (dupe) return c.json({ id: dupe.id, message: dupe, deduped: true }, 200)
    const file = form.get('file') as unknown as File | null
    if (file && typeof (file as any).arrayBuffer === 'function') {
      const res = await storeFile(c.env, file, 'chat')
      if (!res.ok) return c.json({ error: res.error }, res.status as 400)
      attachmentKey = res.object.key
      attachmentMime = res.object.mime
      attachmentName = (file as any).name
      await recordMedia(c.env.DB, res.object.key, c.get('userId'), res.object.mime, res.object.size, 'chat')
    }
  } else {
    const b = await c.req.json().catch(() => ({})) as any
    body = String(b.body ?? '')
    if (typeof b.client_id === 'string' && b.client_id) clientId = b.client_id
    const dupe = await findByClientId()
    if (dupe) return c.json({ id: dupe.id, message: dupe, deduped: true }, 200)
  }

  // p454 (audit 78): one shared long-text cap, same as project posts.
  if (body.trim().length > 5000) return c.json({ error: 'Message is too long (5,000 characters max).' }, 400)
  if (!body.trim() && !attachmentKey) return c.json({ error: 'Message is empty' }, 400)

  let id: string
  try {
    id = await insertMessage(c.env.DB, {
      conversation_id: conv.id, sender_id: senderId, body: body.trim(),
      attachment_key: attachmentKey, attachment_mime: attachmentMime, attachment_name: attachmentName,
      client_id: clientId,
    })
  } catch (e) {
    // A retry of the same send won the race: the unique index stopped
    // this copy — return the row that landed instead of a 500.
    const dupe = await findByClientId()
    if (dupe) return c.json({ id: dupe.id, message: dupe, deduped: true }, 200)
    throw e
  }
  const row = await c.env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(id).first<any>()
  const other = conv.participant_a === senderId ? conv.participant_b : conv.participant_a
  // Answering an inquiry happens by sending, not by opening: when the
  // realtor who received an inquiry sends this message, their open
  // inquiries from this person are marked answered and leave the
  // New inquiries list. The conversation stays in Messages either way.
  await markRealtorLeadsResponded(c.env.DB, senderId, other)
  // Step 6 (CC-03/CC-05): the notification pipeline (row + push + email)
  // runs off the request path via waitUntil — a notify failure can no
  // longer fail a message that was stored, and the push is covered so
  // it can't be cancelled when the response leaves.
  notifyInBackground(c, createNotification(c.env, other, 'message_received', { conversation_id: conv.id }))
  return c.json({ id, message: row }, 201)
})

// POST /api/conversations/:id/read — mark incoming messages read.
messagesRouter.post('/conversations/:id/read', requireProSignupPayment, async (c) => {
  const conv = await getConversation(c.env.DB, c.req.param('id'))
  if (!conv) return c.json({ error: 'Not found' }, 404)
  if (!isConversationParty(conv, c.get('userId'))) return c.json({ error: 'Forbidden' }, 403)
  await markConversationRead(c.env.DB, conv.id, c.get('userId'))
  return c.json({ ok: true })
})
