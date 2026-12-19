// #135 (Dec 19 2026, Gabriel's ruling): projects and quotes expire.
// A posted job stays open 30 days, and the owner is warned 3 days
// before it closes; a sent quote stays acceptable for 14 days from
// the moment it was sent. Both clocks run from the row's created_at.
//
// Quotes carry no expiry column: their stored status stays 'sent'
// (the status CHECK is untouched) and the effective status is
// computed here — a 'sent' quote past its 14 days reads 'expired'
// everywhere the backend serves it, and the accept door refuses it.
// Projects do stamp their close: the hourly job moves the row to
// status 'closed' with expired_at set (see services/hourlyJobs).

export const PROJECT_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const PROJECT_WARN_BEFORE_MS = 3 * 24 * 60 * 60 * 1000
export const QUOTE_TTL_MS = 14 * 24 * 60 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000

/** Parse a row's created_at; a missing/unparseable value (possible
 *  in hand-built legacy rows) reads as "just posted" so the expiry
 *  fields can never throw or read a live row as expired. Real rows
 *  always carry a real timestamp (created_at is NOT NULL). */
function createdMs(iso: string): number {
  const t = new Date(iso).getTime()
  return Number.isFinite(t) ? t : Date.now()
}

function plusIso(iso: string, ms: number): string {
  return new Date(createdMs(iso) + ms).toISOString().replace(/\.\d+Z$/, '.000Z')
}

export function projectExpiresAt(createdAt: string): string {
  return plusIso(createdAt, PROJECT_TTL_MS)
}

export function quoteExpiresAt(createdAt: string): string {
  return plusIso(createdAt, QUOTE_TTL_MS)
}

/** True when a still-open project has reached its 30 days. The
 *  stored status flips to 'closed' on the next hourly run; the
 *  doors and payloads use this so the lag is never visible. */
export function projectAgeExpired(
  p: { status: string; created_at: string },
  nowMs: number = Date.now(),
): boolean {
  if (p.status !== 'open' && p.status !== 'quoted') return false
  return createdMs(p.created_at) + PROJECT_TTL_MS <= nowMs
}

/** True when the project should READ as expired: the hourly job has
 *  stamped it, or it is a live/closed row past its 30 days. A
 *  cancelled, booked, in-progress or completed project never reads
 *  expired — expiry only ever applies to jobs nobody hired from. */
export function projectReadsExpired(
  p: { status: string; created_at: string; expired_at?: string | null },
  nowMs: number = Date.now(),
): boolean {
  if (p.expired_at) return true
  if (p.status !== 'open' && p.status !== 'quoted' && p.status !== 'closed') return false
  return createdMs(p.created_at) + PROJECT_TTL_MS <= nowMs
}

/** The status a quote reads as: a 'sent' quote past its 14 days is
 *  'expired'; every other stored status reads as itself, forever. */
export function effectiveQuoteStatus(
  q: { status: string; created_at: string },
  nowMs: number = Date.now(),
): string {
  if (q.status === 'sent' && createdMs(q.created_at) + QUOTE_TTL_MS <= nowMs) {
    return 'expired'
  }
  return q.status
}

/** Payload fields for a project: when it stops taking quotes, how
 *  many whole days are left (live projects only), and whether it
 *  reads expired. */
export function projectExpiryFields(
  p: { status: string; created_at: string; expired_at?: string | null },
  nowMs: number = Date.now(),
): { expires_at: string; days_left: number | null; expired: boolean } {
  const expires_at = projectExpiresAt(p.created_at)
  const expired = projectReadsExpired(p, nowMs)
  const live = p.status === 'open' || p.status === 'quoted'
  const days_left = live
    ? Math.max(0, Math.ceil((new Date(expires_at).getTime() - nowMs) / DAY_MS))
    : null
  return { expires_at, days_left, expired }
}

/** Payload fields for a quote: the effective status plus when the
 *  quote stops being acceptable and the whole days left on it. */
export function quoteExpiryFields(
  q: { status: string; created_at: string },
  nowMs: number = Date.now(),
): { status: string; expires_at: string; days_left: number | null } {
  const expires_at = quoteExpiresAt(q.created_at)
  const status = effectiveQuoteStatus(q, nowMs)
  const days_left = q.status === 'sent'
    ? Math.max(0, Math.ceil((new Date(expires_at).getTime() - nowMs) / DAY_MS))
    : null
  return { status, expires_at, days_left }
}
