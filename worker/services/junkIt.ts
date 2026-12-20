// Junk It business rules — pure helpers so routes, cron, and tests share one source of truth.
// Status transitions and privacy shaping must stay server-side; the app never decides them.

export const JUNK_IT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const JUNK_IT_STATUSES = ['active', 'accepted', 'expired', 'cancelled', 'completed'] as const
export type JunkItStatus = typeof JUNK_IT_STATUSES[number]

export const JUNK_IT_ACCESS = ['inside', 'outside', 'garage', 'basement', 'curbside'] as const
export type JunkItAccess = typeof JUNK_IT_ACCESS[number]

export const JUNK_IT_MAX_PHOTOS = 8
export const JUNK_IT_MAX_DESCRIPTION = 400

export function isJunkItStatus(value: unknown): value is JunkItStatus {
  return typeof value === 'string' && (JUNK_IT_STATUSES as readonly string[]).includes(value)
}

export function expiresAtFrom(createdAt: Date | string | number): string {
  const t = new Date(createdAt).getTime()
  if (!Number.isFinite(t)) throw new Error('Invalid created-at for Junk It expiry')
  return new Date(t + JUNK_IT_TTL_MS).toISOString().replace(/\.\d+Z$/, '.000Z')
}

export function isPastExpiry(expiresAt: string, now = Date.now()): boolean {
  const t = Date.parse(expiresAt)
  return Number.isFinite(t) && t <= now
}

export function parsePhotoKeys(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean)
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed.map(String).map((s) => s.trim()).filter(Boolean)
    } catch { /* ignore */ }
  }
  return []
}

export function normalizeAccess(raw: unknown): JunkItAccess | null {
  const v = String(raw ?? '').trim().toLowerCase()
  return (JUNK_IT_ACCESS as readonly string[]).includes(v) ? v as JunkItAccess : null
}

/** Pickup locations are multi-select now. Stored as a JSON array in the
 * existing access TEXT column; legacy rows hold a single bare value and
 * still parse to a one-item list. */
export function parseAccessList(raw: unknown): JunkItAccess[] {
  const out: JunkItAccess[] = []
  const push = (v: unknown) => {
    const one = normalizeAccess(v)
    if (one && !out.includes(one)) out.push(one)
  }
  if (Array.isArray(raw)) { raw.forEach(push); return out }
  if (typeof raw === 'string') {
    const s = raw.trim()
    if (s.startsWith('[')) {
      try {
        const p = JSON.parse(s)
        if (Array.isArray(p)) { p.forEach(push); return out }
      } catch { /* fall through to single-value parse */ }
    }
    if (s) push(s)
  }
  return out
}

export function serializeAccessList(list: JunkItAccess[]): string | null {
  return list.length ? JSON.stringify(list) : null
}

/** Stairs answer as a level: 0 = no stairs, 1 = one flight, 2 = two
 * flights, 3 = three or more. Legacy rows stored a yes/no flag; 1 still
 * reads as one flight. */
export function normalizeStairsLevel(raw: unknown): 0 | 1 | 2 | 3 {
  if (raw === true) return 1
  if (raw === false || raw == null) return 0
  const n = typeof raw === 'string' ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0
  return Math.max(0, Math.min(3, Math.round(n))) as 0 | 1 | 2 | 3
}

export const JUNK_IT_URGENCY = ['asap', 'within_3_days', 'flexible'] as const
export type JunkItUrgency = typeof JUNK_IT_URGENCY[number]

export function normalizeUrgency(raw: unknown): JunkItUrgency | null {
  const v = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  return (JUNK_IT_URGENCY as readonly string[]).includes(v) ? v as JunkItUrgency : null
}

/** The pickup ZIP that drives discovery/distance. ZIP+4 collapses to 5. */
export function normalizePickupZip(raw: unknown): string | null {
  const m = String(raw ?? '').match(/\b(\d{5})(?:-\d{4})?\b/)
  return m ? m[1] : null
}

export function normalizeQuantity(raw: unknown): string | null {
  const v = String(raw ?? '').trim().slice(0, 80)
  return v || null
}

export const JUNK_IT_AVAILABILITY = ['today', 'tomorrow', 'this_week'] as const
export type JunkItAvailability = typeof JUNK_IT_AVAILABILITY[number]

/** Pickup availability is a preference (today / tomorrow / this week), never a booked appointment. */
export function normalizeJunkItAvailability(raw: unknown): JunkItAvailability | null {
  const v = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  return (JUNK_IT_AVAILABILITY as readonly string[]).includes(v) ? v as JunkItAvailability : null
}

export const JUNK_IT_MIN_BID_CENTS = 100
export const JUNK_IT_MAX_BID_CENTS = 100_000_00

/** A bid must be a whole-cent amount inside the sane range; anything else is rejected. */
export function normalizeBidAmountCents(raw: unknown): number | null {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  const cents = Math.round(n)
  if (cents < JUNK_IT_MIN_BID_CENTS || cents > JUNK_IT_MAX_BID_CENTS) return null
  return cents
}

export function normalizeBidNote(raw: unknown): string {
  return String(raw ?? '').trim().slice(0, 500)
}

export function flag01(raw: unknown): 0 | 1 {
  if (raw === true || raw === 1 || raw === '1' || raw === 'true') return 1
  return 0
}

export type AcceptDecision =
  | { ok: true }
  | { ok: false; error: string; code: 'already_accepted' | 'cancelled' | 'expired' | 'unavailable' }

/** Whether an ACTIVE request can still be claimed (status + wall-clock expiry). */
export function canAcceptJunkIt(status: string, expiresAt: string, now = Date.now()): AcceptDecision {
  if (status === 'accepted' || status === 'completed') {
    return { ok: false, error: 'This Junk It request has already been accepted.', code: 'already_accepted' }
  }
  if (status === 'cancelled') {
    return { ok: false, error: 'This Junk It request was cancelled.', code: 'cancelled' }
  }
  if (status === 'expired' || (status === 'active' && isPastExpiry(expiresAt, now))) {
    return { ok: false, error: 'This Junk It request has expired.', code: 'expired' }
  }
  if (status !== 'active') {
    return { ok: false, error: 'This Junk It request is no longer available.', code: 'unavailable' }
  }
  return { ok: true }
}

/** Whether an owner can repost a request as a fresh one.
 *  Dec 20, 2026: Gabriel reversed the p449/#140 call after phone
 *  testing. ONLY an expired request reposts. A cancelled request is
 *  the owner's Delete, and Delete is permanent -- the gate refuses
 *  it exactly like an active or accepted one. */
export function canRepostJunkIt(status: string, expiresAt: string, now = Date.now()): { ok: true } | { ok: false; error: string } {
  if (status === 'expired' || (status === 'active' && isPastExpiry(expiresAt, now))) return { ok: true }
  return { ok: false, error: 'Only an expired Junk It request can be reposted.' }
}

/** p449 (audit C5/115): cancel is allowed while waiting AND after a pro
 *  was chosen -- the accepted state is exactly the one that used to get
 *  stuck forever. Completed is the only finished state that cannot. */
export function canCancelJunkIt(status: string): { ok: true } | { ok: false; error: string } {
  if (status !== 'active' && status !== 'accepted') {
    return { ok: false, error: 'This Junk It request can no longer be cancelled.' }
  }
  return { ok: true }
}

/** p449 (audit C31/142): a bid's 'today' availability is only honest on
 *  the day it was written (America/New_York civil day, the product
 *  timezone). After that it reads as no stated availability instead of
 *  claiming 'today' forever. */
export function freshBidAvailability(
  availability: string | null, createdAt: string, now = new Date(),
): string | null {
  if (!availability) return null
  if (availability !== 'today') return availability
  // p458: BOTH sides are America/New_York civil days. Slicing the UTC
  // date off createdAt disagreed with the ET day every evening from
  // 7pm ET to midnight ET, so a bid written that ET day lost its
  // 'today' on the day it was written.
  const etDay = (when: Date) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(when)
    const y = parts.find((x) => x.type === 'year')?.value ?? ''
    const m = parts.find((x) => x.type === 'month')?.value ?? ''
    const d = parts.find((x) => x.type === 'day')?.value ?? ''
    return y + '-' + m + '-' + d
  }
  const written = new Date(createdAt)
  if (Number.isNaN(written.getTime())) return null
  return etDay(written) === etDay(now) ? 'today' : null
}

export function canCompleteJunkIt(status: string): { ok: true } | { ok: false; error: string } {
  if (status !== 'accepted') {
    return { ok: false, error: 'Only an accepted Junk It job can be marked complete.' }
  }
  return { ok: true }
}

/** City / ZIP for the professional feed — never the street line. */
export function publicAreaFromAddress(address: string | null | undefined): string {
  const raw = String(address || '').trim()
  if (!raw) return ''
  const zip = raw.match(/\b\d{5}(?:-\d{4})?\b/)
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (parts.length >= 2) {
    const tail = parts.slice(1).join(', ')
    return tail.length > 48 && zip ? zip[0] : tail
  }
  if (zip) return zip[0]
  return ''
}

export function expirationEmailCopy(): { subject: string; heading: string; body: string } {
  return {
    subject: 'Your WorkinPros Junk It Request Has Expired',
    heading: 'Your Junk It request expired',
    body:
      'Your Junk It request has expired because no professional accepted it within 7 days.\n\n' +
      'If you still need your junk removed, you can create a new Junk It request through the WorkinPros app.',
  }
}

export interface JunkItRowLike {
  id: string
  owner_id: string
  pro_id: string | null
  status: string
  description: string
  photo_keys: string | string[]
  address: string | null
  lat: number | null
  lng: number | null
  access: string | null
  stairs: number
  heavy: number
  quantity: string | null
  pickup_zip?: string | null
  urgency?: string | null
  created_at: string
  updated_at: string
  expires_at: string
  agreed_price_cents?: number | null
  accepted_at: string | null
  completed_at: string | null
  cancelled_at: string | null
}

export interface JunkItViewer {
  id: string
  role: string
}

export interface JunkItShapeExtras {
  distance_mi?: number | null
  conversation_id?: string | null
  owner?: { id: string; full_name: string; phone?: string | null } | null
  pro?: { id: string; full_name: string; business_name?: string | null; phone?: string | null } | null
  /** Pro viewer: they already told the owner they're interested. */
  interested?: boolean
  /** Pro viewer: their chat with the owner, opened when they expressed interest. */
  interest_conversation_id?: string | null
  /** Owner viewer: how many pros are interested. */
  interest_count?: number
  /** Pro viewer: their own bid on this request (never anyone else's). */
  my_bid?: {
    amount_cents: number
    availability: string | null
    note: string
    status: string
    conversation_id: string | null
    created_at: string
    updated_at: string
  } | null
  /** Owner viewer: how many active bids this request has. */
  bid_count?: number
}

/**
 * Privacy: professionals see area/ZIP + photos + job details before accept.
 * Full address, name, and phone only after the request is assigned to them (or for the owner).
 */
export function shapeJunkItForViewer(
  row: JunkItRowLike,
  viewer: JunkItViewer,
  extras: JunkItShapeExtras = {},
): Record<string, unknown> {
  const photos = parsePhotoKeys(row.photo_keys)
  const isOwner = viewer.id === row.owner_id
  const isAssignedPro = viewer.role === 'pro' && !!row.pro_id && viewer.id === row.pro_id
  const revealed = isOwner || isAssignedPro
  const availableToPros = row.status === 'active' && !isPastExpiry(row.expires_at)

  return {
    id: row.id,
    status: row.status,
    description: row.description || '',
    photo_keys: photos,
    photo_count: photos.length,
    access: parseAccessList(row.access),
    stairs: normalizeStairsLevel(row.stairs),
    heavy: !!row.heavy,
    quantity: row.quantity,
    urgency: normalizeUrgency(row.urgency),
    pickup_zip: normalizePickupZip(row.pickup_zip),
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
    accepted_at: row.accepted_at,
    completed_at: row.completed_at,
    cancelled_at: row.cancelled_at,
    area: normalizePickupZip(row.pickup_zip) ?? publicAreaFromAddress(row.address),
    distance_mi: extras.distance_mi ?? null,
    available: availableToPros,
    address: revealed ? row.address : null,
    owner_id: revealed ? row.owner_id : undefined,
    pro_id: revealed ? row.pro_id : undefined,
    owner: revealed ? extras.owner ?? null : null,
    pro: revealed ? extras.pro ?? null : null,
    conversation_id: revealed ? extras.conversation_id ?? null : (extras.interest_conversation_id ?? null),
    i_interested: viewer.role === 'pro' && !isOwner ? !!extras.interested || isAssignedPro : undefined,
    interest_count: isOwner ? extras.interest_count ?? 0 : undefined,
    my_bid: viewer.role === 'pro' && !isOwner ? extras.my_bid ?? null : undefined,
    bid_count: isOwner ? extras.bid_count ?? 0 : undefined,
    agreed_price_cents: revealed ? row.agreed_price_cents ?? null : undefined,
  }
}

/** In-memory claim used by tests to mirror the SQL `WHERE status='active'` mutex. */
export function claimJunkItInMemory<T extends { id: string; status: string; expires_at: string; pro_id: string | null; accepted_at: string | null }>(
  rows: T[],
  id: string,
  proId: string,
  nowIso: string,
  nowMs = Date.parse(nowIso),
): { ok: true; row: T } | { ok: false; error: string; code: 'already_accepted' | 'cancelled' | 'expired' | 'unavailable' } {
  const row = rows.find((r) => r.id === id)
  if (!row) return { ok: false, error: 'Junk It request not found.', code: 'unavailable' }
  const gate = canAcceptJunkIt(row.status, row.expires_at, nowMs)
  if (!gate.ok) return gate
  // Second check is the atomic predicate — another claim may have won between read and write.
  if (row.status !== 'active') {
    return { ok: false, error: 'This Junk It request has already been accepted.', code: 'already_accepted' }
  }
  row.status = 'accepted'
  row.pro_id = proId
  row.accepted_at = nowIso
  return { ok: true, row }
}
