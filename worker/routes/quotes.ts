// Module 4 — Quotes & bidding. Mounted at /api root (owns /quotes and /projects/:id/quotes POST).

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { rateLimit } from '../middleware/rateLimit'
import { createNotification } from '../services/notify'
import { log } from '../services/log'
import {
  getProjectById, createQuote, getQuoteById, listQuotesByPro, acceptQuoteTx,
  declineQuoteIfSent, withdrawQuoteIfSent, reopenProjectIfOnlyWithdrawnQuotes,
  listQuotesForProject,
  proHasBiddableService, findOrCreateConversation, getUserById,
} from '../db/queries'
import { normalizeQuoteDates, quoteTodayKey } from '../services/quoteDates'
import {
  effectiveQuoteStatus, projectAgeExpired, projectReadsExpired, quoteExpiryFields,
} from '../services/expiry'
import { leadAccessDenied } from './leads'
import { isBlockedEitherDirection } from '../services/blocks'

export const quotesRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
// Scoped guards (not '*') — these routers share the /api root mount, so a wildcard guard would
// leak onto sibling routers' public routes. requireActiveSubscription only bites pro/realtor
// callers, so property owner accept/decline actions pass through untouched.
quotesRouter.use('/quotes', sessionGuard, requireActiveSubscription)
quotesRouter.use('/quotes/*', sessionGuard, requireActiveSubscription)
quotesRouter.use('/projects/*', sessionGuard, requireActiveSubscription)

function jsonArr(s: string): unknown[] { try { return JSON.parse(s) } catch { return [] } }
function shapeQuote(q: any) { return { ...q, available_dates: jsonArr(q.available_dates), ...quoteExpiryFields(q) } }

function parseDollarAmountCents(input: unknown): number {
  const normalized = String(input ?? '').trim().replace(/[$,\s]/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return NaN
  return Math.round(Number(normalized) * 100)
}

// POST /api/projects/:id/quotes — pro submits a quote.
quotesRouter.post('/projects/:id/quotes', requireRole('pro'),
  rateLimit({ max: 30, windowMs: 60_000, key: 'quote-create' }), async (c) => {
    const project = await getProjectById(c.env.DB, c.req.param('id'))
    if (!project) return c.json({ error: 'Project not found' }, 404)
    if (project.status !== 'open' && project.status !== 'quoted') {
      return c.json({ error: 'Project is no longer accepting quotes' }, 409)
    }
    // #135: a live-status project past its 30 days is expired even
    // before the hourly job stamps the close.
    if (projectAgeExpired(project)) {
      return c.json({ error: 'This project has expired' }, 409)
    }
    // A pro with no usable services can't quote (a lone custom service stays locked
    // until an admin approves it in the Services tab).
    if (!(await proHasBiddableService(c.env.DB, c.get('userId')))) {
      return c.json({ error: 'Add at least one approved service in Settings → Services before sending quotes. Custom services unlock once our team approves them.' }, 403)
    }
    // Dec 16 audit: quoting is the event that reveals the exact address,
    // so it re-runs the SAME server access check as the feed and detail
    // (profile radius from the pro's service-area point, budget floor,
    // own-project, US center) instead of trusting that the lead was
    // reached through the feed. Trade stays a feed filter, not a gate:
    // the app feed shows every trade inside the radius.
    const denied = await leadAccessDenied(c.env, c.get('userId'), project, { requireMatch: false })
    if (denied) return c.json(denied.code ? { error: denied.error, code: denied.code } : { error: denied.error }, denied.status)
    if (await isBlockedEitherDirection(c.env.DB, c.get('userId'), project.owner_id)) {
      return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
    }
    const b = await c.req.json().catch(() => ({})) as any
    const amount = b.amount_cents != null
      ? Math.round(Number(b.amount_cents))
      : parseDollarAmountCents(b.amount)
    // p449 (audit C2/111+112, Gabriel's rule): one shared cap with Junk
    // It -- $100,000 max, $1.00 floor. A penny quote can no longer win
    // 'Best value', and roofs/remodels can be quoted honestly.
    const MAX_QUOTE_CENTS = 100_000_00
    const MIN_QUOTE_CENTS = 100
    if (!Number.isFinite(amount) || amount < MIN_QUOTE_CENTS || amount > MAX_QUOTE_CENTS) {
      return c.json({ error: 'Enter a quote between $1.00 and $100,000.00' }, 400)
    }

    const { dates: availableDates, error: dateError } = normalizeQuoteDates(b.available_dates, quoteTodayKey())
    if (dateError) return c.json({ error: dateError }, 400)

    // One non-withdrawn quote per pro per project (0108's partial
    // unique index is the arbiter when two sends race this check).
    // Withdrawn history never blocks a corrected quote; a live,
    // declined or accepted quote still does.
    const existing = (await listQuotesForProject(c.env.DB, project.id))
      .find((q) => q.pro_id === c.get('userId') && q.status !== 'withdrawn')
    if (existing) {
      return c.json({
        error: existing.status === 'declined'
          ? 'Your quote on this project was declined'
          : 'You already have an active quote on this project',
      }, 409)
    }

    try {
      const quote = await createQuote(c.env.DB, {
        project_id: project.id, pro_id: c.get('userId'), amount_cents: amount,
        message: b.message ? String(b.message) : undefined,
        available_dates: availableDates,
      })
      // p449 (audit C7/117): the project died between the read above and
      // the insert -- no quote, and no 'new quote' notice on a dead job.
      if (!quote) {
        return c.json({ error: 'Project is no longer accepting quotes' }, 409)
      }
      await createNotification(c.env, project.owner_id, 'quote_received',
        { project_id: project.id, quote_id: quote.id, amount_cents: amount })
      log.info('analytics.event', {
        event: 'quote_submitted',
        project_id: project.id,
        category: project.category,
        pro_id: c.get('userId'),
      })
      log.info('analytics.event', {
        event: 'pro_responded',
        project_id: project.id,
        category: project.category,
      })
      return c.json({ quote: shapeQuote(quote) }, 201)
    } catch (e: any) {
      if (String(e?.message ?? '').includes('UNIQUE')) {
        return c.json({ error: 'You already quoted this project' }, 409)
      }
      throw e
    }
  })

// GET /api/quotes — pro's sent quotes.
quotesRouter.get('/quotes', requireRole('pro'), async (c) => {
  const rows = await listQuotesByPro(c.env.DB, c.get('userId'))
  return c.json({ quotes: rows.map(shapeQuote) })
})

// POST /api/quotes/:id/accept — property owner accepts → booking (atomic).
quotesRouter.post('/quotes/:id/accept', requireRole('homeowner', 'realtor'), async (c) => {
  const quote = await getQuoteById(c.env.DB, c.req.param('id'))
  if (!quote) return c.json({ error: 'Quote not found' }, 404)
  const project = await getProjectById(c.env.DB, quote.project_id)
  if (!project || project.owner_id !== c.get('userId')) {
    return c.json({ error: 'You do not have access to this project.' }, 403)
  }
  if (quote.status !== 'sent') return c.json({ error: 'Quote is not pending' }, 409)
  // #135: a sent quote stays acceptable for 14 days from send; past
  // that it reads expired and the accept door refuses it plainly.
  if (effectiveQuoteStatus(quote) === 'expired') {
    return c.json({ error: 'This quote has expired' }, 409)
  }
  if (project.status !== 'open' && project.status !== 'quoted') {
    return c.json({
      error: projectReadsExpired(project) || projectAgeExpired(project)
        ? 'This project has expired' : 'Project already booked',
    }, 409)
  }
  // p449 (audit C24/132): a blocked pair cannot reopen contact by
  // accepting an old quote from before the block.
  if (await isBlockedEitherDirection(c.env.DB, c.get('userId'), quote.pro_id)) {
    return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
  }

  const body = await c.req.json().catch(() => ({})) as { scheduled_at?: string | null; undated?: boolean }
  const scheduledAt = body.scheduled_at ? String(body.scheduled_at) : undefined
  // 'Explicitly undated' must be said out loud: undated:true, or a
  // scheduled_at key sent as null. A missing key alone is the old
  // silent path and now gets the pick-a-date error when dates exist.
  const explicitUndated = body.undated === true
    || ('scheduled_at' in body && body.scheduled_at === null)
  let bookingId: string | null
  try {
    bookingId = await acceptQuoteTx(c.env.DB, quote, c.get('userId'), scheduledAt, {
      today: quoteTodayKey(), explicitUndated,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (msg === 'scheduled_at_required') {
      return c.json({ error: 'Pick one of the dates offered on this quote.' }, 400)
    }
    if (msg === 'scheduled_at_not_offered') {
      return c.json({ error: 'That date is not one of the pro\'s offered times.' }, 400)
    }
    if (msg === 'scheduled_at_past') {
      return c.json({ error: 'That date has already passed. Pick a future date the pro offered.' }, 400)
    }
    throw err
  }
  if (!bookingId) return c.json({ error: 'Project already booked' }, 409) // lost a concurrent-accept race
  // No platform escrow: accepting books the job with no charge. Payment happens between
  // the owner and pro in Messages (Venmo / Zelle / Cash App / PayPal / Apple Pay).
  const payment = null
  const conversationId = await findOrCreateConversation(
    c.env.DB, c.get('userId'), quote.pro_id, project.id, bookingId,
  )
  const ownerUser = await getUserById(c.env.DB, c.get('userId'))
  const ownerName = ownerUser?.full_name?.trim() || 'Homeowner'
  await createNotification(c.env, quote.pro_id, 'quote_accepted', {
    project_id: project.id,
    quote_id: quote.id,
    booking_id: bookingId,
    conversation_id: conversationId,
    owner_name: ownerName,
  })
  await createNotification(c.env, c.get('userId'), 'booking_confirmed', { booking_id: bookingId })
  // p449 (audit C36/149): the pros whose quotes this accept just
  // auto-declined hear about it, same as a manual decline tells them.
  try {
    const siblings = await listQuotesForProject(c.env.DB, project.id)
    for (const s of siblings) {
      if (s.id !== quote.id && s.status === 'declined' && (s as any).declined_kind === 'auto') {
        await createNotification(c.env, s.pro_id, 'quote_declined', { project_id: project.id, quote_id: s.id })
      }
    }
  } catch (err) { console.error('[quotes] auto-decline notify failed', err) }
  return c.json({
    ok: true, booking_id: bookingId, pro_id: quote.pro_id, project_id: project.id,
    conversation_id: conversationId, payment,
  })
})

// POST /api/quotes/:id/accept/confirm — retired (no platform job charges).
quotesRouter.post('/quotes/:id/accept/confirm', requireRole('homeowner', 'realtor'), async (c) => {
  return c.json({ error: 'Job payments are arranged in Messages — WorkinPros does not charge job money.' }, 410)
})

// POST /api/quotes/:id/decline — property owner declines one quote.
quotesRouter.post('/quotes/:id/decline', requireRole('homeowner', 'realtor'), async (c) => {
  const quote = await getQuoteById(c.env.DB, c.req.param('id'))
  if (!quote) return c.json({ error: 'Quote not found' }, 404)
  const project = await getProjectById(c.env.DB, quote.project_id)
  if (!project || project.owner_id !== c.get('userId')) {
    return c.json({ error: 'You do not have access to this project.' }, 403)
  }
  if (quote.status !== 'sent') return c.json({ error: 'Quote is not pending' }, 409)
  const declined = await declineQuoteIfSent(c.env.DB, quote.id, c.get('userId'))
  if (!declined) return c.json({ error: 'Quote is not pending' }, 409)
  await createNotification(c.env, quote.pro_id, 'quote_declined', { project_id: project.id, quote_id: quote.id })
  return c.json({ ok: true })
})

// POST /api/quotes/:id/withdraw — pro retracts their quote.
quotesRouter.post('/quotes/:id/withdraw', requireRole('pro'), async (c) => {
  const quote = await getQuoteById(c.env.DB, c.req.param('id'))
  if (!quote) return c.json({ error: 'Quote not found' }, 404)
  if (quote.pro_id !== c.get('userId')) {
    return c.json({ error: 'You do not have access to this quote.' }, 403)
  }
  if (quote.status !== 'sent') return c.json({ error: 'Only pending quotes can be withdrawn' }, 409)
  const withdrawn = await withdrawQuoteIfSent(c.env.DB, quote.id, c.get('userId'))
  if (!withdrawn) return c.json({ error: 'Only pending quotes can be withdrawn' }, 409)
  await reopenProjectIfOnlyWithdrawnQuotes(c.env.DB, quote.project_id)
  // p449 (audit C36/149): the homeowner hears a quote was withdrawn.
  const proj = await getProjectById(c.env.DB, quote.project_id)
  if (proj) {
    await createNotification(c.env, proj.owner_id, 'quote_withdrawn', { project_id: proj.id, quote_id: quote.id })
  }
  return c.json({ ok: true })
})
