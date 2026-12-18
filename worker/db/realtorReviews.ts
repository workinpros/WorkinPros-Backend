// Simple Realtor reviews (p238). One homeowner review per accepted
// Request, and only after both sides confirm the relationship. Kept in
// its own small module so the existing Request/profile payloads (and the
// website that reads them) are untouched.

import { nowIso, uuid } from './queries'

const STATE_COLUMNS = `
  c.id AS request_id, c.realtor_id, c.homeowner_id, c.status,
  c.interest, c.listing_id,
  c.homeowner_confirmed_at, c.realtor_confirmed_at,
  rr.id AS review_id, rr.rating AS review_rating`

export function shapeRealtorReviewState(row: any) {
  return {
    request_id: row.request_id,
    realtor_id: row.realtor_id,
    homeowner_id: row.homeowner_id,
    status: row.status,
    interest: row.interest ?? null,
    listing_id: row.listing_id ?? null,
    homeowner_confirmed: !!row.homeowner_confirmed_at,
    realtor_confirmed: !!row.realtor_confirmed_at,
    review_id: row.review_id ?? null,
    review_rating: row.review_rating ?? null,
  }
}

/** Review state for every accepted Request this person is part of. */
export async function listRealtorReviewStates(db: D1Database, userId: string) {
  const { results } = await db.prepare(
    `SELECT ${STATE_COLUMNS}
     FROM realtor_consult_requests c
     LEFT JOIN realtor_reviews rr ON rr.request_id = c.id
     WHERE c.status = 'accepted' AND (c.realtor_id = ? OR c.homeowner_id = ?)
     ORDER BY c.created_at DESC, c.requested_at DESC`,
  ).bind(userId, userId).all<any>()
  return (results ?? []).map(shapeRealtorReviewState)
}

export async function getRealtorReviewState(db: D1Database, requestId: string) {
  const row = await db.prepare(
    `SELECT ${STATE_COLUMNS}
     FROM realtor_consult_requests c
     LEFT JOIN realtor_reviews rr ON rr.request_id = c.id
     WHERE c.id = ?`,
  ).bind(requestId).first<any>()
  return row ? shapeRealtorReviewState(row) : null
}

/** Confirm my side only. Idempotent: confirming twice changes nothing. */
export async function confirmRealtorRequest(
  db: D1Database, requestId: string, side: 'homeowner' | 'realtor',
): Promise<void> {
  const column = side === 'homeowner' ? 'homeowner_confirmed_at' : 'realtor_confirmed_at'
  await db.prepare(
    `UPDATE realtor_consult_requests SET ${column} = COALESCE(${column}, ?)
     WHERE id = ? AND status = 'accepted'`,
  ).bind(nowIso(), requestId).run()
}

export async function createRealtorReview(
  db: D1Database,
  d: { request_id: string; realtor_id: string; homeowner_id: string; rating: number; comment?: string | null },
): Promise<string> {
  const id = uuid()
  await db.prepare(
    `INSERT INTO realtor_reviews (id, request_id, realtor_id, homeowner_id, rating, comment, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, d.request_id, d.realtor_id, d.homeowner_id, d.rating, d.comment ?? null, nowIso()).run()
  return id
}

export async function listRealtorReviews(db: D1Database, realtorId: string) {
  const { results } = await db.prepare(
    `SELECT rr.id, rr.rating, rr.comment, rr.created_at,
            u.full_name AS reviewer_name
     FROM realtor_reviews rr
     JOIN users u ON u.id = rr.homeowner_id
     WHERE rr.realtor_id = ?
     ORDER BY rr.created_at DESC`,
  ).bind(realtorId).all<any>()
  return results ?? []
}
