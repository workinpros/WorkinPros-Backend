// Module 7 — Two-way reviews (double-blind). Mounted at /api root.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireProSignupPayment } from '../middleware/requireSubscription'
import {
  getBookingById, getReviewForBookingDirection, createReview, publishBookingReviews,
  deleteReviewRequestNotifications,
  recomputeProRating, listPendingReviewBookings, listPublishedReviewsForPro, getTrustScore,
  listPublishedReviewsForHomeowner, getUserById, parseCategoryScore, canViewHomeownerReviews,
} from '../db/queries'
import { createNotification } from '../services/notify'
import { listedRealtorProfile } from '../services/listedGates'
import { isLive, isProductionEnv } from '../services/stripe'
import {
  listRealtorReviewStates, getRealtorReviewState, confirmRealtorRequest,
  createRealtorReview, listRealtorReviews,
} from '../db/realtorReviews'

/** True only when the booking homeowner account is a realtor. */
export function isRealtorManagedHomeowner(role: string | null | undefined): boolean {
  return role === 'realtor'
}

export const reviewsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

// GET /api/reviews/pending — bookings awaiting my review (auth).
reviewsRouter.get('/reviews/pending', sessionGuard, requireProSignupPayment, async (c) => {
  const rows = await listPendingReviewBookings(c.env.DB, c.get('userId'))
  return c.json({ pending: rows })
})

// POST /api/bookings/:id/review — submit my review. Publishes both when both sides have submitted.
reviewsRouter.post('/bookings/:id/review', sessionGuard, requireProSignupPayment, async (c) => {
  const booking = await getBookingById(c.env.DB, c.req.param('id'))
  if (!booking) return c.json({ error: 'Booking not found' }, 404)
  const me = c.get('userId')
  const isHomeowner = booking.homeowner_id === me
  const isPro = booking.pro_id === me
  if (!isHomeowner && !isPro) return c.json({ error: 'Forbidden' }, 403)
  if (booking.status !== 'completed') return c.json({ error: 'Booking is not completed yet' }, 409)

  const b = await c.req.json().catch(() => ({})) as any
  const rating = Math.round(Number(b.rating))
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return c.json({ error: 'Rating must be 1–5' }, 400)
  }

  const direction = isHomeowner ? 'hw_to_pro' : 'pro_to_hw'
  const targetId = isHomeowner ? booking.pro_id : booking.homeowner_id

  // Realtor-managed jobs: pro→hw is N/A (would score the realtor). Publish owner/realtor
  // reviews immediately instead of waiting for a counter-review that can never arrive.
  // The booking's homeowner account must actually be a realtor — a client-supplied
  // on_behalf_of_client_id is not enough.
  const homeowner = await getUserById(c.env.DB, booking.homeowner_id)
  const realtorManaged = isRealtorManagedHomeowner(homeowner?.role)
  if (direction === 'pro_to_hw' && realtorManaged) {
    return c.json({
      error: 'Customer reputation reviews are not available for realtor-managed jobs.',
    }, 409)
  }
  if (await getReviewForBookingDirection(c.env.DB, booking.id, direction)) {
    // p476: a stale reminder led them here — retire it on the way out.
    await deleteReviewRequestNotifications(c.env.DB, me, booking.id)
    return c.json({ error: 'You already reviewed this job' }, 409)
  }

  // Category scores are optional and only meaningful for owner→pro reviews (they feed the
  // public pro profile breakdown).
  const cats = direction === 'hw_to_pro' ? (b.categories ?? b) : {}
  await createReview(c.env.DB, {
    booking_id: booking.id, author_id: me, target_id: targetId, direction,
    rating, comment: b.comment ? String(b.comment).slice(0, 2000) : undefined,
    quality: parseCategoryScore((cats as any)?.quality),
    communication: parseCategoryScore((cats as any)?.communication),
    timeliness: parseCategoryScore((cats as any)?.timeliness),
    value: parseCategoryScore((cats as any)?.value),
  })
  // p476: my review is in — my "Leave a review" reminder for this
  // booking has done its job.
  await deleteReviewRequestNotifications(c.env.DB, me, booking.id)

  let published = false
  let counter: any = null
  if (realtorManaged && direction === 'hw_to_pro') {
    await publishBookingReviews(c.env.DB, booking.id)
    await recomputeProRating(c.env.DB, booking.pro_id)
    published = true
  } else {
    // Double-blind: if the counterpart already submitted, publish both now.
    counter = await getReviewForBookingDirection(
      c.env.DB, booking.id, isHomeowner ? 'pro_to_hw' : 'hw_to_pro',
    )
    if (counter) {
      await publishBookingReviews(c.env.DB, booking.id)
      await recomputeProRating(c.env.DB, booking.pro_id)
      published = true
    }
  }
  if (published) {
    // The review(s) just became visible: tell each person they received
    // one — the person just reviewed, and (when the counter-review
    // published at the same moment) the submitter too.
    const meUser = await getUserById(c.env.DB, me)
    await createNotification(c.env, targetId, 'review_received', {
      booking_id: booking.id,
      rating,
      reviewer_name: meUser?.full_name || undefined,
      pro_id: booking.pro_id,
    })
    if (counter) {
      const targetUser = await getUserById(c.env.DB, targetId)
      await createNotification(c.env, me, 'review_received', {
        booking_id: booking.id,
        rating: counter.rating,
        reviewer_name: targetUser?.full_name || undefined,
        pro_id: booking.pro_id,
      })
    }
  } else {
    // Not visible yet — prompt the other side to leave their review.
    await createNotification(c.env, targetId, 'review_request', {
      booking_id: booking.id,
      project_id: booking.project_id || undefined,
      published,
    })
  }
  return c.json({ ok: true, published })
})

// GET /api/pros/:id/reviews — public pro reviews.
reviewsRouter.get('/pros/:id/reviews', async (c) => {
  // #99: same paging contract as the profile payload.
  const limit = Math.min(500, Math.max(1, Math.floor(Number(c.req.query('reviews_limit'))) || 100))
  const offset = Math.max(0, Math.floor(Number(c.req.query('reviews_offset'))) || 0)
  const rows = await listPublishedReviewsForPro(c.env.DB, c.req.param('id'), { limit, offset })
  return c.json({ reviews: rows.map((r) => ({ rating: r.rating, comment: r.comment, published_at: r.published_at })) })
})

// GET /api/homeowners/:id/reviews — reviews a property owner received from pros (their reputation as a
// customer). Auth-gated: only signed-in users (pros sizing up a lead before quoting) can view.
reviewsRouter.get('/homeowners/:id/reviews', sessionGuard, async (c) => {
  const id = c.req.param('id')
  // #75: the random-ID door is closed — only the homeowner and
  // involved/looking Pros (a real work link) may open these reviews.
  if (!(await canViewHomeownerReviews(c.env.DB, c.get('userId'), id))) {
    return c.json({ error: 'Not found' }, 404)
  }
  const [rows, score] = await Promise.all([
    listPublishedReviewsForHomeowner(c.env.DB, id),
    getTrustScore(c.env.DB, id),
  ])
  return c.json({
    trust_score: score.n ? Math.round(score.avg * 100) / 100 : 0,
    review_count: score.n,
    reviews: rows.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      published_at: r.published_at,
      company_name: r.company_name || r.author_name || 'Company',
      author_name: r.author_name || null,
      job_title: r.job_title || null,
    })),
  })
})

// GET /api/me/trust-score — property owner's private customer score + company ratings.
reviewsRouter.get('/me/trust-score', sessionGuard, async (c) => {
  const me = c.get('userId')
  const [s, rows] = await Promise.all([
    getTrustScore(c.env.DB, me),
    listPublishedReviewsForHomeowner(c.env.DB, me),
  ])
  return c.json({
    trust_score: s.n ? Math.round(s.avg * 100) / 100 : 0,
    review_count: s.n,
    reviews: rows.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      published_at: r.published_at,
      company_name: r.company_name || r.author_name || 'Company',
      job_title: r.job_title || null,
    })),
  })
})

// ── Simple Realtor reviews (p238, Gabriel Dec 9) ─────────────────────────
// Only a real client can review: the Request was accepted, both sides
// confirm ("Was [name] your Realtor?" / "Was [name] your client?"), then
// the homeowner can leave ONE review for that Request. No open
// profile-page reviews and no flagging system. Accepted showing requests
// ride the same Requests table, so they work exactly the same way.

// GET /api/me/realtor-review-states — review state for my accepted Requests.
reviewsRouter.get('/me/realtor-review-states', sessionGuard, async (c) => {
  return c.json({ states: await listRealtorReviewStates(c.env.DB, c.get('userId')) })
})

// POST /api/realtor-requests/:id/confirm — confirm my side of an accepted Request.
reviewsRouter.post('/realtor-requests/:id/confirm', sessionGuard, async (c) => {
  const state = await getRealtorReviewState(c.env.DB, c.req.param('id'))
  if (!state) return c.json({ error: 'Request not found' }, 404)
  const me = c.get('userId')
  const side = state.homeowner_id === me ? 'homeowner' : state.realtor_id === me ? 'realtor' : null
  if (!side) return c.json({ error: 'Forbidden' }, 403)
  if (state.status !== 'accepted') return c.json({ error: 'This request was not accepted' }, 409)
  await confirmRealtorRequest(c.env.DB, state.request_id, side)
  return c.json({ ok: true, state: await getRealtorReviewState(c.env.DB, state.request_id) })
})

// POST /api/realtor-requests/:id/review — the homeowner's one review.
reviewsRouter.post('/realtor-requests/:id/review', sessionGuard, async (c) => {
  const state = await getRealtorReviewState(c.env.DB, c.req.param('id'))
  if (!state) return c.json({ error: 'Request not found' }, 404)
  const me = c.get('userId')
  if (state.homeowner_id !== me) return c.json({ error: 'Forbidden' }, 403)
  if (state.status !== 'accepted') return c.json({ error: 'This request was not accepted' }, 409)
  if (!state.homeowner_confirmed || !state.realtor_confirmed) {
    return c.json({ error: 'Both sides need to confirm first' }, 409)
  }
  if (state.review_id) return c.json({ error: 'You already reviewed this Realtor' }, 409)
  const b = await c.req.json().catch(() => ({})) as any
  const rating = Math.round(Number(b.rating))
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return c.json({ error: 'Rating must be 1-5' }, 400)
  }
  const comment = b.comment ? String(b.comment).trim().slice(0, 2000) : ''
  let id: string
  try {
    id = await createRealtorReview(c.env.DB, {
      request_id: state.request_id,
      realtor_id: state.realtor_id,
      homeowner_id: me,
      rating,
      comment: comment || null,
    })
  } catch (e) {
    // #207: two submits racing — the check above passed for both and
    // the loser's insert hits the one-review-per-Request unique key.
    // That is the friendly already-reviewed answer, not a 500.
    const again = await getRealtorReviewState(c.env.DB, state.request_id)
    if (again?.review_id) return c.json({ error: 'You already reviewed this Realtor' }, 409)
    throw e
  }
  return c.json({ ok: true, id }, 201)
})

// GET /api/realtors/:id/reviews — public Realtor reviews (no fake stars:
// average is null until a real client has reviewed).
reviewsRouter.get('/realtors/:id/reviews', async (c) => {
  const realtor = await getUserById(c.env.DB, c.req.param('id'))
  if (!realtor || realtor.role !== 'realtor') return c.json({ error: 'Not found' }, 404)
  // #87: the public reviews door follows the same listed gate as the
  // public profile — a hidden, unpaid, or suspended Realtor's reviews
  // (with reviewer names) are not public. Every other public Realtor
  // door (profile, consult, leads) already 404s for them.
  if (realtor.status !== 'active') return c.json({ error: 'Not found' }, 404)
  if (!(await listedRealtorProfile(c.env.DB, realtor, isLive(c.env) || isProductionEnv(c.env)))) {
    return c.json({ error: 'Not found' }, 404)
  }
  const rows = await listRealtorReviews(c.env.DB, realtor.id)
  const count = rows.length
  const average = count
    ? Math.round((rows.reduce((sum: number, r: any) => sum + Number(r.rating || 0), 0) / count) * 10) / 10
    : null
  return c.json({
    average,
    count,
    reviews: rows.map((r: any) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      created_at: r.created_at,
      reviewer_name: r.reviewer_name || 'Client',
    })),
  })
})
