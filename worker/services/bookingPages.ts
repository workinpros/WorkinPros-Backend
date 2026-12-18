/**
 * Keyset pages for GET /api/bookings. The cursor is base64url(JSON), not a
 * split of the date string, so a scheduled_at that contains "|" stays intact.
 * Order matches the unpaged list, plus booking id as the tie-breaker:
 * dated rows first (scheduled_at ASC), then undated, created_at DESC, id ASC.
 */

export const BOOKING_PAGE_MAX = 200

export type BookingCursor = {
  /** 1 when scheduled_at is null. Dated rows are 0 and sort first. */
  n: 0 | 1
  /** scheduled_at for a dated row. Null when the row is undated. */
  s: string | null
  c: string
  i: string
}

export function parseBookingPageLimit(raw: string | null): number | null {
  if (raw == null || !/^\d+$/.test(raw)) return null
  const limit = Number(raw)
  if (!Number.isInteger(limit) || limit < 1 || limit > BOOKING_PAGE_MAX) return null
  return limit
}

export function encodeBookingCursor(cursor: BookingCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '')
}

export function decodeBookingCursor(token: string): BookingCursor | null {
  if (!token || token.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(token)) return null
  try {
    const padded = token.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (token.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<BookingCursor>
    if (parsed.n !== 0 && parsed.n !== 1) return null
    if (typeof parsed.c !== 'string' || parsed.c.length === 0 || parsed.c.length > 200) return null
    if (typeof parsed.i !== 'string' || parsed.i.length === 0 || parsed.i.length > 200) return null
    if (parsed.n === 0) {
      if (typeof parsed.s !== 'string' || parsed.s.length > 200) return null
    } else if (parsed.s != null) {
      return null
    }
    return { n: parsed.n, s: parsed.n === 0 ? parsed.s ?? '' : null, c: parsed.c, i: parsed.i }
  } catch {
    return null
  }
}

export function bookingCursorFromRow(row: {
  id?: string | null
  scheduled_at?: string | null
  created_at?: string | null
}): BookingCursor | null {
  if (!row.id || !row.created_at) return null
  if (row.scheduled_at == null) return { n: 1, s: null, c: row.created_at, i: row.id }
  return { n: 0, s: String(row.scheduled_at), c: row.created_at, i: row.id }
}
