// Junk It — mobile junk-removal marketplace. Mounted at /api root.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { rateLimit } from '../middleware/rateLimit'
import { geocode, boundingBox, distanceMiles, bandLeadDistance } from '../services/geocode'
import { createNotification, notifyInBackground } from '../services/notify'
import { fanoutJunkItToPros } from '../services/junkItFanout'
import { isBlockedEitherDirection, listBlockedCounterpartIds } from '../services/blocks'
import { detectJunkItems } from '../services/junkDetect'
import {
  canAcceptJunkIt,
  isPastExpiry,
  canCancelJunkIt,
  canCompleteJunkIt,
  canRepostJunkIt,
  freshBidAvailability,
  flag01,
  normalizeBidAmountCents,
  normalizeBidNote,
  normalizeJunkItAvailability,
  JUNK_IT_MAX_DESCRIPTION,
  JUNK_IT_MAX_PHOTOS,
  normalizeAccess,
  normalizeQuantity,
  parseAccessList,
  serializeAccessList,
  normalizeStairsLevel,
  normalizeUrgency,
  normalizePickupZip,
  parsePhotoKeys,
  shapeJunkItForViewer,
} from '../services/junkIt'
import {
  acceptJunkItBidRow,
  acceptJunkItTx,
  addJunkItInterest,
  closeOtherJunkItBids,
  countJunkItBids,
  createJunkItOffer,
  findJunkItByConversation, listJunkItIdsByConversation, claimJunkItRepost,
  getConversation,
  getJunkItBid,
  getJunkItOffer,
  isConversationParty,
  listJunkItBids,
  listJunkItBidsByProForRequests,
  listJunkItOffers,
  setJunkItOfferStatus,
  supersedePendingJunkItOffers,
  supersedePendingJunkItOffersForRequest,
  updateJunkItAgreedPrice,
  createJunkItBooking,
  updateJunkItBookingAmount,
  completeJunkItBooking,
  upsertJunkItBid,
  assertOwnedMediaKeys,
  countJunkItInterests,
  getJunkItInterest,
  listJunkItInterests,
  cancelJunkItTx,
  listJunkItStakeholderProIds,
  getJunkItBooking,
  getBookingById,
  completeJunkItTx,
  createJunkItRequest,
  findOrCreateConversation,
  getJunkItById,
  getProProfile,
  getUserById,
  listAvailableJunkIt,
  getEffectiveJunkItPrefs,
  upsertJunkItProPreferences,
  listJunkItBidRequestIds,
  listJunkItByOwner,
  listJunkItByPro,
  nowIso,
  proOffersJunkRemoval,
  recordAnalyticsEvent,
  updateUserProfile,
} from '../db/queries'

export const junkItRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
junkItRouter.use('/junk-it', sessionGuard, requireActiveSubscription)
junkItRouter.use('/junk-it/*', sessionGuard, requireActiveSubscription)

function roundMiles(n: number): number {
  return Math.round(n * 10) / 10
}

async function extrasFor(
  env: Env,
  row: Awaited<ReturnType<typeof getJunkItById>> & object,
  viewerId: string,
  viewerRole: string,
  distanceMi?: number | null,
) {
  if (!row) {
    // #62: no row, no engagement — a passed-in distance is banded too.
    const band = distanceMi == null ? null : bandLeadDistance(distanceMi)
    return { distance_mi: band ? band.distance_mi : null, distance_band: band ? band.distance_band : null }
  }
  const revealed = viewerId === row.owner_id || (viewerRole === 'pro' && row.pro_id === viewerId)
  let conversation_id: string | null = null
  let owner: { id: string; full_name: string; phone?: string | null } | null = null
  let pro: { id: string; full_name: string; business_name?: string | null; phone?: string | null } | null = null
  if (revealed && row.pro_id) {
    conversation_id = await findOrCreateConversation(env.DB, row.owner_id, row.pro_id, null, null)
    const ownerRow = await getUserById(env.DB, row.owner_id)
    const proUser = await getUserById(env.DB, row.pro_id)
    const prof = await getProProfile(env.DB, row.pro_id)
    owner = ownerRow
      ? { id: ownerRow.id, full_name: ownerRow.full_name || 'Property owner', phone: ownerRow.phone }
      : null
    pro = proUser
      ? {
        id: proUser.id,
        full_name: proUser.full_name || 'Pro',
        business_name: prof?.business_name || null,
        phone: proUser.phone,
      }
      : null
  }
  let interested = false
  let interest_conversation_id: string | null = null
  let interest_count: number | undefined
  if (viewerRole === 'pro' && viewerId !== row.owner_id && row.pro_id !== viewerId) {
    const mine = await getJunkItInterest(env.DB, row.id, viewerId)
    interested = !!mine
    interest_conversation_id = mine?.conversation_id ?? null
  }
  if (viewerId === row.owner_id) interest_count = await countJunkItInterests(env.DB, row.id)
  let my_bid: NonNullable<Parameters<typeof shapeJunkItForViewer>[2]>['my_bid'] = null
  let bid_count: number | undefined
  if (viewerRole === 'pro' && viewerId !== row.owner_id) {
    const bid = await getJunkItBid(env.DB, row.id, viewerId)
    if (bid) {
      my_bid = {
        amount_cents: bid.amount_cents,
        availability: bid.availability,
        note: bid.note,
        status: bid.status,
        conversation_id: bid.conversation_id,
        created_at: bid.created_at,
        updated_at: bid.updated_at,
      }
    }
  }
  if (viewerId === row.owner_id) bid_count = await countJunkItBids(env.DB, row.id)
  // #62: a browsing Pro sees a range band, not the exact distance to
  // the home. The owner and the chosen (engaged) Pro keep the real
  // number — the chosen Pro gets the address anyway.
  const engagedViewer = viewerId === row.owner_id || (!!row.pro_id && row.pro_id === viewerId)
  const band = distanceMi == null || engagedViewer ? null : bandLeadDistance(distanceMi)
  return {
    distance_mi: band ? band.distance_mi : (distanceMi ?? null),
    distance_band: band ? band.distance_band : null,
    conversation_id, owner, pro, interested, interest_conversation_id, interest_count, my_bid, bid_count,
  }
}

function bidShape(bid: Awaited<ReturnType<typeof getJunkItBid>> & object) {
  // p449 (audit C31/142): 'today' ages out at midnight (see freshBidAvailability).
  ;(bid as any).availability = freshBidAvailability((bid as any).availability ?? null, String((bid as any).created_at ?? ''))
  return {
    amount_cents: bid.amount_cents,
    availability: bid.availability,
    note: bid.note,
    status: bid.status,
    conversation_id: bid.conversation_id,
    created_at: bid.created_at,
    updated_at: bid.updated_at,
  }
}

async function shaped(
  env: Env,
  row: NonNullable<Awaited<ReturnType<typeof getJunkItById>>>,
  viewer: { id: string; role: string },
  distanceMi?: number | null,
) {
  const extras = await extrasFor(env, row, viewer.id, viewer.role, distanceMi)
  return shapeJunkItForViewer(row, viewer, extras)
}

function acceptErrorStatus(code: string): 409 {
  void code
  return 409
}

/** The board center + saved settings, one way for feed, detail, bid and
 *  interest (Dec 16 audit). The saved search ZIP wins; the pro's account
 *  location / service area is only the fallback. */
async function junkItBoard(env: Env, userId: string) {
  const [pro, profile, prefs] = await Promise.all([
    getUserById(env.DB, userId),
    getProProfile(env.DB, userId),
    getEffectiveJunkItPrefs(env.DB, userId),
  ])
  let center: { lat: number; lng: number } | null = null
  if (prefs.search_zip) {
    center = prefs.lat != null && prefs.lng != null
      ? { lat: prefs.lat, lng: prefs.lng }
      : await geocode(env, `${prefs.search_zip}, USA`)
  }
  if (!center) {
    center = (pro?.lat != null && pro?.lng != null) ? { lat: pro.lat, lng: pro.lng } : null
    if (!center && profile?.service_area_zip) {
      const pt = await geocode(env, `${profile.service_area_zip}, USA`)
      if (pt) {
        center = pt
        await updateUserProfile(env.DB, userId, { lat: pt.lat, lng: pt.lng })
      }
    }
  }
  return { center, prefs }
}

/** Distance gate for one active request. A saved radius of null is the
 *  board's own "Any" choice and stays any; a finite saved radius is the
 *  limit detail/bid/interest enforce — a query string never widens it.
 *  Returns the distance when allowed, or null when outside/unprovable. */
function junkItDistanceAllowed(
  row: { lat: number | null; lng: number | null },
  board: Awaited<ReturnType<typeof junkItBoard>>,
): { ok: boolean; distanceMi: number | null } {
  const { center, prefs } = board
  const distanceMi = center && row.lat != null && row.lng != null
    ? roundMiles(distanceMiles(center, { lat: row.lat, lng: row.lng }))
    : null
  if (prefs.radius_mi == null) return { ok: true, distanceMi }
  if (distanceMi == null) return { ok: false, distanceMi }
  return { ok: distanceMi <= prefs.radius_mi, distanceMi }
}

// POST /api/junk-it — property owner posts a photo-first junk-removal request.
junkItRouter.post(
  '/junk-it',
  requireRole('homeowner', 'realtor'),
  rateLimit({ max: 20, windowMs: 60_000, key: 'junk-it-create' }),
  async (c) => {
    const b = await c.req.json().catch(() => ({})) as any
    const photos = parsePhotoKeys(b.photo_keys)
    if (!photos.length) return c.json({ error: 'Add at least one photo of the junk so pros can see the job.' }, 400)
    if (photos.length > JUNK_IT_MAX_PHOTOS) {
      return c.json({ error: `You can attach up to ${JUNK_IT_MAX_PHOTOS} photos.` }, 400)
    }
    const photoErr = await assertOwnedMediaKeys(c.env.DB, c.get('userId'), photos, ['junk_it'])
    if (photoErr) return c.json({ error: photoErr }, 400)

    const user = await getUserById(c.env.DB, c.get('userId'))
    const address = String(b.address ?? user?.address ?? '').trim()
    const pickupZip = normalizePickupZip(b.pickup_zip) ?? normalizePickupZip(address)
    if (!address && !pickupZip) {
      return c.json({ error: 'Add a pickup ZIP code so nearby pros can find this job.' }, 400)
    }
    // The pickup ZIP drives discovery and distance. The street address stays
    // on the request for the winner reveal; it never sets the search point.
    const point = pickupZip
      ? await geocode(c.env, `${pickupZip}, USA`)
      : await geocode(c.env, address)
    if (!point) {
      return c.json({ error: 'We could not verify that location. Check the ZIP and try again.' }, 422)
    }

    const description = String(b.description ?? '').trim().slice(0, JUNK_IT_MAX_DESCRIPTION)
    const job = await createJunkItRequest(c.env.DB, {
      owner_id: c.get('userId'),
      description,
      photo_keys: photos,
      address: address || null,
      lat: point.lat,
      lng: point.lng,
      access: serializeAccessList(parseAccessList(b.access)),
      stairs: normalizeStairsLevel(b.stairs),
      heavy: flag01(b.heavy),
      quantity: normalizeQuantity(b.quantity),
      pickup_zip: pickupZip,
      urgency: normalizeUrgency(b.urgency),
    })

    void recordAnalyticsEvent(c.env.DB, {
      event: 'junk_it_request_posted',
      path: 'app',
      role: c.get('role'),
      props: { junk_it_id: job.id },
    })
    await createNotification(c.env, c.get('userId'), 'junk_it_posted', { junk_it_id: job.id })
    // Alert eligible Junk Removal pros in the background — posting never waits on it.
    notifyInBackground(c, fanoutJunkItToPros(c.env, job).then(() => undefined))

    const viewer = { id: c.get('userId'), role: c.get('role') }
    return c.json({ junk_it: await shaped(c.env, job, viewer) }, 201)
  },
)

// GET /api/junk-it — owner: own list. Pro: available ACTIVE requests in service radius.
junkItRouter.post('/junk-it/detect', rateLimit({ max: 20, windowMs: 60_000, key: 'junk-it-detect', perAccount: true }), async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { photo_key?: unknown }
  const photoKey = String(b?.photo_key || '').trim()
  if (!photoKey) return c.json({ error: 'photo_key is required' }, 400)
  const ownedErr = await assertOwnedMediaKeys(c.env.DB, c.get('userId'), [photoKey], ['junk_it'])
  if (ownedErr) return c.json({ error: ownedErr }, 403)
  return c.json(await detectJunkItems(c.env, photoKey))
})

junkItRouter.get('/junk-it', async (c) => {
  const role = c.get('role')
  const userId = c.get('userId')
  const viewer = { id: userId, role }
  if (role === 'homeowner' || role === 'realtor') {
    const rows = await listJunkItByOwner(c.env.DB, userId)
    const junk_it = await Promise.all(rows.map((r) => shaped(c.env, r, viewer)))
    return c.json({ junk_it })
  }
  if (role !== 'pro') return c.json({ error: 'Forbidden' }, 403)

  // Junk It bidding is only for pros who offer Junk Removal.
  const eligible = await proOffersJunkRemoval(c.env.DB, userId)
  if (!eligible) return c.json({ junk_it: [], eligible: false })

  // Phase 2: the board's own saved search settings win — the search ZIP is
  // the center and its radius is the filter (junkItBoard above).
  const { center, prefs } = await junkItBoard(c.env, userId)
  const savedRadius = prefs.radius_mi == null ? 10000 : prefs.radius_mi
  // Dec 16 audit: ?distance= may only narrow the saved board radius.
  // "Any" (saved null) is the board's own choice and stays any.
  const asked = c.req.query('distance') ? parseFloat(c.req.query('distance')!) : NaN
  const distance = Number.isFinite(asked) && asked > 0 ? Math.min(asked, savedRadius) : savedRadius
  const radiusActive = !!(center && distance && distance < 1000)
  const bbox = radiusActive && center ? boundingBox(center, distance!) : undefined
  let rows = await listAvailableJunkIt(c.env.DB, nowIso(), bbox)
  // A job the pro already bid on never disappears behind the radius filter.
  const myBidIds = await listJunkItBidRequestIds(c.env.DB, userId)
  if (myBidIds.length) {
    const seen = new Set(rows.map((r) => r.id))
    for (const id of myBidIds) {
      if (seen.has(id)) continue
      const extra = await getJunkItById(c.env.DB, id)
      if (extra && extra.status === 'active' && extra.expires_at > nowIso()) rows.push(extra)
    }
  }
  if (radiusActive && center) {
    const bidSet = new Set(myBidIds)
    // p449 (audit C31/142): no coordinates = distance unprovable = the
    // row fails the radius filter (it used to sail through).
    rows = rows.filter((j) => (j.lat != null && j.lng != null
      && distanceMiles(center!, { lat: j.lat, lng: j.lng }) <= distance!) || bidSet.has(j.id))
  }
  // p449 (audit C24/132): blocked owners never reach the Junk It board.
  {
    const blocked = await listBlockedCounterpartIds(c.env.DB, userId)
    if (blocked.size) rows = rows.filter((j) => !blocked.has(j.owner_id))
  }
  const myBids = await listJunkItBidsByProForRequests(c.env.DB, userId, rows.map((r) => r.id))
  const bidByRequest = new Map(myBids.map((b) => [b.junk_it_id, b]))
  const items = rows.map((r) => {
    const d = (center && r.lat != null && r.lng != null)
      ? roundMiles(distanceMiles(center, { lat: r.lat, lng: r.lng }))
      : null
    const mine = bidByRequest.get(r.id)
    return shapeJunkItForViewer(r, viewer, { distance_mi: d, my_bid: mine ? bidShape(mine) : null })
  })
  return c.json({ junk_it: items, eligible: true })
})

// GET /api/junk-it/mine — owner: own list. Pro: accepted / completed jobs.
junkItRouter.get('/junk-it/mine', async (c) => {
  const role = c.get('role')
  const userId = c.get('userId')
  const viewer = { id: userId, role }
  if (role === 'homeowner' || role === 'realtor') {
    const rows = await listJunkItByOwner(c.env.DB, userId)
    const junk_it = await Promise.all(rows.map((r) => shaped(c.env, r, viewer)))
    return c.json({ junk_it })
  }
  if (role !== 'pro') return c.json({ error: 'Forbidden' }, 403)
  const rows = await listJunkItByPro(c.env.DB, userId)
  const junk_it = await Promise.all(rows.map((r) => shaped(c.env, r, viewer)))
  return c.json({ junk_it })
})

// GET /api/junk-it/preferences — the pro's saved Junk It board settings
// (seeded from their service area until they save their own).
junkItRouter.get('/junk-it/preferences', async (c) => {
  if (c.get('role') !== 'pro') return c.json({ error: 'Forbidden' }, 403)
  const prefs = await getEffectiveJunkItPrefs(c.env.DB, c.get('userId'))
  return c.json({ preferences: prefs })
})

// PUT /api/junk-it/preferences — save board settings. Junk-It-only: the
// pro's business address and Leads radius are never touched here.
junkItRouter.put('/junk-it/preferences', async (c) => {
  if (c.get('role') !== 'pro') return c.json({ error: 'Forbidden' }, 403)
  const userId = c.get('userId')
  const b = (await c.req.json().catch(() => ({}))) as {
    search_zip?: unknown; radius_mi?: unknown; sort?: unknown
  }
  const current = await getEffectiveJunkItPrefs(c.env.DB, userId)
  let searchZip = current.search_zip
  if ('search_zip' in b) {
    if (b.search_zip == null || b.search_zip === '') {
      searchZip = null
    } else {
      const z = normalizePickupZip(b.search_zip)
      if (!z) return c.json({ error: 'Invalid ZIP code' }, 400)
      searchZip = z
    }
  }
  let radius = current.radius_mi
  if ('radius_mi' in b) {
    if (b.radius_mi == null) {
      radius = null
    } else {
      const n = Number(b.radius_mi)
      if (![10, 25, 50, 100].includes(n)) return c.json({ error: 'Invalid radius' }, 400)
      radius = n
    }
  }
  let sort = current.sort
  if ('sort' in b) {
    if (b.sort !== 'nearest' && b.sort !== 'newest') return c.json({ error: 'Invalid sort' }, 400)
    sort = b.sort
  }
  let lat = current.lat
  let lng = current.lng
  if (searchZip !== current.search_zip || (searchZip && lat == null)) {
    if (searchZip) {
      const pt = await geocode(c.env, `${searchZip}, USA`)
      lat = pt?.lat ?? null
      lng = pt?.lng ?? null
    } else {
      lat = null
      lng = null
    }
  }
  await upsertJunkItProPreferences(c.env.DB, userId, {
    search_zip: searchZip, radius_mi: radius, sort, lat, lng,
  })
  const saved = await getEffectiveJunkItPrefs(c.env.DB, userId)
  return c.json({ preferences: saved })
})

// GET /api/junk-it/:id
junkItRouter.get('/junk-it/:id', async (c) => {
  const row = await getJunkItById(c.env.DB, c.req.param('id'))
  if (!row) return c.json({ error: 'Not found' }, 404)
  const userId = c.get('userId')
  const role = c.get('role')
  const isOwner = row.owner_id === userId
  const isAssigned = row.pro_id === userId
  // p449 (audit C31/139): an expired request is closed in detail too --
  // the feed already hides it; a stale link must not reopen it.
  if (!isOwner && !isAssigned && row.status === 'active' && isPastExpiry(row.expires_at)) {
    return c.json({ error: 'Not found' }, 404)
  }
  // p449 (audit C24/132): a blocked pair sees nothing of each other here.
  if (!isOwner && !isAssigned
    && await isBlockedEitherDirection(c.env.DB, userId, row.owner_id)) {
    return c.json({ error: 'Not found' }, 404)
  }
  const available = row.status === 'active' && role === 'pro'
  if (!isOwner && !isAssigned && !available) return c.json({ error: 'Not found' }, 404)
  if (available && !isOwner && !isAssigned && !(await proOffersJunkRemoval(c.env.DB, userId))) {
    return c.json({ error: 'Not found' }, 404)
  }
  if (available && !isOwner && !isAssigned && role !== 'pro') return c.json({ error: 'Forbidden' }, 403)

  let distanceMi: number | null = null
  if (role === 'pro' && !isOwner) {
    const board = await junkItBoard(c.env, userId)
    const gate = junkItDistanceAllowed(row, board)
    distanceMi = gate.distanceMi
    // Dec 16 audit: detail enforces the saved board radius. The assigned
    // pro and a pro who already bid / showed interest keep access (a job
    // already bid on never disappears behind the radius filter).
    if (!gate.ok && !isAssigned) {
      const [bid, interest] = await Promise.all([
        getJunkItBid(c.env.DB, row.id, userId),
        getJunkItInterest(c.env.DB, row.id, userId),
      ])
      if (!bid && !interest) return c.json({ error: 'Not found' }, 404)
    }
  }
  return c.json({ junk_it: await shaped(c.env, row, { id: userId, role }, distanceMi) })
})

/**
 * Pro expresses interest. This never assigns the job: it opens a chat with the
 * homeowner so they can talk price and details, and the owner chooses a pro.
 */
async function expressInterest(c: any) {
  const id = c.req.param('id')
  const proId = c.get('userId') as string
  const existing = await getJunkItById(c.env.DB, id)
  if (!existing) return c.json({ error: 'Not found' }, 404)
  if (existing.owner_id === proId) return c.json({ error: 'You cannot respond to your own Junk It request.' }, 403)
  if (!(await proOffersJunkRemoval(c.env.DB, proId))) {
    return c.json({ error: 'Only pros who offer Junk Removal can respond to Junk It requests.', code: 'not_eligible' }, 403)
  }
  const gate = canAcceptJunkIt(existing.status, existing.expires_at)
  if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, acceptErrorStatus(gate.code))
  if (await isBlockedEitherDirection(c.env.DB, proId, existing.owner_id)) {
    return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
  }
  // Dec 16 audit: a NEW interest must be inside the saved board radius.
  if (!(await getJunkItInterest(c.env.DB, id, proId))) {
    const dist = junkItDistanceAllowed(existing, await junkItBoard(c.env, proId))
    if (!dist.ok) return c.json({ error: 'This Junk It request is outside your search distance.', code: 'outside_distance' }, 403)
  }

  const conversationId = await findOrCreateConversation(c.env.DB, existing.owner_id, proId, null, null)
  const created = await addJunkItInterest(c.env.DB, id, proId, conversationId)
  if (created) {
    const proUser = await getUserById(c.env.DB, proId)
    const prof = await getProProfile(c.env.DB, proId)
    void recordAnalyticsEvent(c.env.DB, {
      event: 'junk_it_interest',
      path: 'app',
      role: 'pro',
      props: { junk_it_id: id },
    })
    await createNotification(c.env, existing.owner_id, 'junk_it_interest', {
      junk_it_id: id,
      conversation_id: conversationId,
      pro_id: proId,
      pro_name: prof?.business_name || proUser?.full_name || 'A WorkinPros pro',
    })
  }
  const fresh = (await getJunkItById(c.env.DB, id)) || existing
  const viewer = { id: proId, role: 'pro' }
  return c.json({ ok: true, interested: true, junk_it: await shaped(c.env, fresh, viewer), conversation_id: conversationId })
}

// POST /api/junk-it/:id/interest — pro tells the homeowner they want the job.
junkItRouter.post(
  '/junk-it/:id/interest',
  requireRole('pro'),
  rateLimit({ max: 40, windowMs: 60_000, key: 'junk-it-interest' }),
  expressInterest,
)

// POST /api/junk-it/:id/accept — kept for older app builds and the website.
// It no longer claims the job; it only registers interest like /interest.
junkItRouter.post(
  '/junk-it/:id/accept',
  requireRole('pro'),
  rateLimit({ max: 40, windowMs: 60_000, key: 'junk-it-accept' }),
  expressInterest,
)

// POST /api/junk-it/:id/bid — an eligible pro submits a private dollar bid,
// or revises the bid they already placed. One bid per pro per request.
junkItRouter.post(
  '/junk-it/:id/bid',
  requireRole('pro'),
  rateLimit({ max: 40, windowMs: 60_000, key: 'junk-it-bid' }),
  async (c) => {
    const id = c.req.param('id')
    const proId = c.get('userId')
    const existing = await getJunkItById(c.env.DB, id)
    if (!existing) return c.json({ error: 'Not found' }, 404)
    if (existing.owner_id === proId) return c.json({ error: 'You cannot bid on your own Junk It request.' }, 403)
    if (!(await proOffersJunkRemoval(c.env.DB, proId))) {
      return c.json({ error: 'Only pros who offer Junk Removal can bid on Junk It requests.', code: 'not_eligible' }, 403)
    }
    const gate = canAcceptJunkIt(existing.status, existing.expires_at)
    if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, acceptErrorStatus(gate.code))
    if (await isBlockedEitherDirection(c.env.DB, proId, existing.owner_id)) {
      return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
    }
    // Dec 16 audit: a NEW bid must be inside the saved board radius;
    // revising a bid already placed stays allowed.
    if (!(await getJunkItBid(c.env.DB, id, proId))) {
      const dist = junkItDistanceAllowed(existing, await junkItBoard(c.env, proId))
      if (!dist.ok) return c.json({ error: 'This Junk It request is outside your search distance.', code: 'outside_distance' }, 403)
    }

    const b = await c.req.json().catch(() => ({})) as any
    const amount = normalizeBidAmountCents(b.amount_cents)
    if (amount == null) return c.json({ error: 'Enter a bid of at least $1.' }, 400)
    const availability = normalizeJunkItAvailability(b.availability)
    if (!availability) return c.json({ error: 'Say when you could pick up: today, tomorrow, or this week.' }, 400)
    const note = normalizeBidNote(b.note)

    const conversationId = await findOrCreateConversation(c.env.DB, existing.owner_id, proId, null, null)
    const placed = await upsertJunkItBid(c.env.DB, {
      junk_it_id: id,
      pro_id: proId,
      amount_cents: amount,
      availability,
      note,
      conversation_id: conversationId,
    })
    // p362: the request or bid closed after the read above; nothing was
    // revised back to life.
    if (!placed) {
      return c.json({ error: 'This Junk It request is no longer open for bids.', code: 'unavailable' }, 409)
    }
    const { bid, created } = placed
    // A bid also counts as interest, so the homeowner's other lists stay consistent.
    await addJunkItInterest(c.env.DB, id, proId, conversationId)

    const proUser = await getUserById(c.env.DB, proId)
    const prof = await getProProfile(c.env.DB, proId)
    void recordAnalyticsEvent(c.env.DB, {
      event: created ? 'junk_it_bid' : 'junk_it_bid_updated',
      path: 'app',
      role: 'pro',
      props: { junk_it_id: id },
    })
    await createNotification(c.env, existing.owner_id, created ? 'junk_it_bid' : 'junk_it_bid_updated', {
      junk_it_id: id,
      conversation_id: conversationId,
      pro_id: proId,
      pro_name: prof?.business_name || proUser?.full_name || 'A WorkinPros pro',
      amount_cents: amount,
    })
    const fresh = (await getJunkItById(c.env.DB, id)) || existing
    const viewer = { id: proId, role: 'pro' }
    return c.json({
      ok: true,
      created,
      bid: bidShape(bid),
      junk_it: await shaped(c.env, fresh, viewer),
      conversation_id: conversationId,
    })
  },
)

// GET /api/junk-it/:id/bids — owner compares every bid, lowest price first.
// Pros can never read this list: bids stay private between pro and homeowner.
junkItRouter.get('/junk-it/:id/bids', requireRole('homeowner', 'realtor'), async (c) => {
  const row = await getJunkItById(c.env.DB, c.req.param('id'))
  if (!row) return c.json({ error: 'Not found' }, 404)
  if (row.owner_id !== c.get('userId')) return c.json({ error: 'Not found' }, 404)
  const rows = await listJunkItBids(c.env.DB, row.id)
  return c.json({
    bids: rows.map((r) => ({
      pro_id: r.pro_id,
      name: r.business_name || r.full_name || 'Pro',
      full_name: r.full_name || null,
      business_name: r.business_name || null,
      photo_key: r.logo_key || r.avatar_key || null,
      avg_rating: Number(r.avg_rating ?? 0),
      rating_count: Number(r.rating_count ?? 0),
      amount_cents: r.amount_cents,
      availability: r.availability,
      note: r.note || '',
      conversation_id: r.conversation_id,
      status: r.status,
      created_at: r.created_at,
      updated_at: r.updated_at,
    })),
  })
})

// GET /api/junk-it/:id/interests — owner sees pros who want the job.
junkItRouter.get('/junk-it/:id/interests', requireRole('homeowner', 'realtor'), async (c) => {
  const row = await getJunkItById(c.env.DB, c.req.param('id'))
  if (!row) return c.json({ error: 'Not found' }, 404)
  if (row.owner_id !== c.get('userId')) return c.json({ error: 'Not found' }, 404)
  const rows = await listJunkItInterests(c.env.DB, row.id)
  return c.json({
    interests: rows.map((r) => ({
      pro_id: r.pro_id,
      name: r.business_name || r.full_name || 'Pro',
      full_name: r.full_name || null,
      business_name: r.business_name || null,
      photo_key: r.logo_key || r.avatar_key || null,
      avg_rating: Number(r.avg_rating ?? 0),
      rating_count: Number(r.rating_count ?? 0),
      conversation_id: r.conversation_id,
      created_at: r.created_at,
      chosen: row.pro_id === r.pro_id,
    })),
  })
})

// POST /api/junk-it/:id/choose — owner picks one interested pro. This is the only way a job is assigned.
junkItRouter.post(
  '/junk-it/:id/choose',
  requireRole('homeowner', 'realtor'),
  rateLimit({ max: 20, windowMs: 60_000, key: 'junk-it-choose' }),
  async (c) => {
    const id = c.req.param('id')
    const ownerId = c.get('userId')
    const b = await c.req.json().catch(() => ({})) as { pro_id?: unknown }
    const proId = typeof b.pro_id === 'string' ? b.pro_id.trim() : ''
    if (!proId) return c.json({ error: 'Choose a pro.' }, 400)
    const existing = await getJunkItById(c.env.DB, id)
    if (!existing || existing.owner_id !== ownerId) return c.json({ error: 'Not found' }, 404)
    const gate = canAcceptJunkIt(existing.status, existing.expires_at)
    if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, acceptErrorStatus(gate.code))
    // p449 (audit C24/132): choosing a blocked pro reopens contact the
    // block was meant to close.
    if (await isBlockedEitherDirection(c.env.DB, ownerId, proId)) {
      return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
    }
    const interest = await getJunkItInterest(c.env.DB, id, proId)
    if (!interest) return c.json({ error: 'That pro has not asked for this job.' }, 409)

    // Accepting a bid locks its price in as the agreed price. A pro with no
    // bid (the older interest-only path) is chosen with no price attached.
    const winningBid = await getJunkItBid(c.env.DB, id, proId)
    const priceCents = winningBid && winningBid.status === 'active' ? winningBid.amount_cents : null
    const claimed = await finalizeAccept(c.env, existing, proId, priceCents, undefined, priceCents)
    if (!claimed) {
      const again = await getJunkItById(c.env.DB, id)
      const late = canAcceptJunkIt(again?.status || 'accepted', again?.expires_at || existing.expires_at)
      // p362: still open means the bid moved after it was read; the claim
      // refused to lock a price the homeowner never saw.
      if (late.ok) {
        return c.json({ error: 'That bid just changed. Look at the current price and choose again.', code: 'bid_changed' }, 409)
      }
      return c.json({ error: late.error, code: late.code }, 409)
    }

    const conversationId = interest.conversation_id
      || await findOrCreateConversation(c.env.DB, ownerId, proId, null, null)
    void recordAnalyticsEvent(c.env.DB, {
      event: 'junk_it_request_accepted',
      path: 'app',
      role: c.get('role'),
      props: { junk_it_id: id },
    })
    await createNotification(c.env, proId, 'junk_it_chosen', { junk_it_id: id, conversation_id: conversationId })
    const others = (await listJunkItInterests(c.env.DB, id)).filter((r) => r.pro_id !== proId)
    for (const other of others) {
      await createNotification(c.env, other.pro_id, 'junk_it_not_chosen', { junk_it_id: id })
    }
    return c.json({
      ok: true,
      junk_it: await shaped(c.env, claimed, { id: ownerId, role: c.get('role') }),
      conversation_id: conversationId,
    })
  },
)

/**
 * The one place a Junk It job is assigned: the atomic claim (which records
 * the agreed price in the same write), then the bookkeeping that follows —
 * the winning bid is marked accepted, every other bid closes, and live
 * offers on the request are replaced. Notifications stay with the callers;
 * each acceptance path words them for its own flow.
 */
async function finalizeAccept(
  env: Env,
  row: NonNullable<Awaited<ReturnType<typeof getJunkItById>>>,
  winnerProId: string,
  priceCents: number | null,
  viaOfferId?: string,
  expectedBidAmountCents?: number | null,
): Promise<NonNullable<Awaited<ReturnType<typeof getJunkItById>>> | null> {
  const claimed = await acceptJunkItTx(env.DB, row.id, winnerProId, priceCents, undefined, {
    expectedBidAmountCents: expectedBidAmountCents ?? null,
    pendingOfferId: viaOfferId ?? null,
  })
  if (!claimed) return null
  const bid = await getJunkItBid(env.DB, row.id, winnerProId)
  if (bid && bid.status === 'active') await acceptJunkItBidRow(env.DB, row.id, winnerProId)
  await closeOtherJunkItBids(env.DB, row.id, winnerProId)
  await supersedePendingJunkItOffersForRequest(env.DB, row.id, viaOfferId)
  if (viaOfferId) await setJunkItOfferStatus(env.DB, viaOfferId, 'accepted')
  // Phase 4: the accepted job becomes a real booking, so scheduling,
  // completion, and reviews run on the shared booking machinery.
  await createJunkItBooking(env.DB, row.id, row.owner_id, winnerProId, bid?.id ?? null, priceCents)
  return claimed
}

function offerShape(offer: NonNullable<Awaited<ReturnType<typeof getJunkItOffer>>>) {
  return {
    id: offer.id,
    junk_it_id: offer.junk_it_id,
    conversation_id: offer.conversation_id,
    from_user_id: offer.from_user_id,
    amount_cents: offer.amount_cents,
    kind: offer.kind,
    status: offer.status,
    created_at: offer.created_at,
    updated_at: offer.updated_at,
  }
}

// POST /api/junk-it/:id/repost — owner reposts an EXPIRED
// request (Dec 20, 2026: cancelled no longer reposts — Delete is permanent)
// request as a fresh one: a new 7-day window, and no bids or interests
// carried over. With no body the copy is exact, as before. #140: the
// client may also send any of the create fields (description, photo_keys,
// address, pickup_zip, access, stairs, heavy, quantity, urgency) to
// change them on the fresh copy — the same validation a new post gets.
junkItRouter.post(
  '/junk-it/:id/repost',
  requireRole('homeowner', 'realtor'),
  rateLimit({ max: 20, windowMs: 60_000, key: 'junk-it-repost' }),
  async (c) => {
    const id = c.req.param('id')
    const ownerId = c.get('userId')
    const existing = await getJunkItById(c.env.DB, id)
    if (!existing || existing.owner_id !== ownerId) return c.json({ error: 'Not found' }, 404)
    const gate = canRepostJunkIt(existing.status, existing.expires_at)
    if (!gate.ok) return c.json({ error: gate.error, code: 'not_expired' }, 409)

    const b = await c.req.json().catch(() => ({})) as any
    const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k)

    // Photos: an edited set is validated exactly like a fresh post's.
    let photos = parsePhotoKeys(existing.photo_keys)
    if (has('photo_keys')) {
      photos = parsePhotoKeys(b.photo_keys)
      if (!photos.length) return c.json({ error: 'Add at least one photo of the junk so pros can see the job.' }, 400)
      if (photos.length > JUNK_IT_MAX_PHOTOS) {
        return c.json({ error: 'You can attach up to ' + JUNK_IT_MAX_PHOTOS + ' photos.' }, 400)
      }
      const photoErr = await assertOwnedMediaKeys(c.env.DB, ownerId, photos, ['junk_it'])
      if (photoErr) return c.json({ error: photoErr }, 400)
    }

    const description = has('description')
      ? String(b.description ?? '').trim().slice(0, JUNK_IT_MAX_DESCRIPTION)
      : existing.description
    const address = has('address')
      ? (String(b.address ?? '').trim() || null)
      : existing.address
    const oldZip = normalizePickupZip(existing.pickup_zip) ?? normalizePickupZip(existing.address)
    const pickupZip = has('pickup_zip')
      ? normalizePickupZip(b.pickup_zip) ?? normalizePickupZip(address)
      : oldZip

    // The point only moves when the owner actually changed the ZIP or the
    // street address — then the new spot is verified the same way a fresh
    // post verifies it. Untouched, the copy keeps the original point.
    let lat = existing.lat
    let lng = existing.lng
    if (pickupZip !== oldZip || address !== existing.address) {
      if (!address && !pickupZip) {
        return c.json({ error: 'Add a pickup ZIP code so nearby pros can find this job.' }, 400)
      }
      const point = pickupZip
        ? await geocode(c.env, pickupZip + ', USA')
        : await geocode(c.env, address as string)
      if (!point) {
        return c.json({ error: 'We could not verify that location. Check the ZIP and try again.' }, 422)
      }
      lat = point.lat
      lng = point.lng
    }

    if ((existing as any).reposted_to_id) {
      return c.json({ error: 'This request was already reposted.', code: 'already_reposted', junk_it_id: (existing as any).reposted_to_id }, 409)
    }
    const newId = crypto.randomUUID()
    if (!(await claimJunkItRepost(c.env.DB, id, ownerId, newId))) {
      return c.json({ error: 'This request was already reposted.', code: 'already_reposted' }, 409)
    }
    const job = await createJunkItRequest(c.env.DB, {
      id: newId,
      owner_id: ownerId,
      description,
      photo_keys: photos,
      address,
      lat,
      lng,
      access: has('access') ? serializeAccessList(parseAccessList(b.access)) : serializeAccessList(parseAccessList(existing.access)),
      stairs: has('stairs') ? normalizeStairsLevel(b.stairs) : normalizeStairsLevel(existing.stairs),
      heavy: has('heavy') ? flag01(b.heavy) : flag01(existing.heavy),
      quantity: has('quantity') ? normalizeQuantity(b.quantity) : normalizeQuantity(existing.quantity),
      pickup_zip: pickupZip,
      urgency: has('urgency') ? normalizeUrgency(b.urgency) : normalizeUrgency(existing.urgency),
    })
    void recordAnalyticsEvent(c.env.DB, {
      event: 'junk_it_request_reposted',
      path: 'app',
      role: c.get('role'),
      props: { junk_it_id: job.id, repost_of: id },
    })
    await createNotification(c.env, ownerId, 'junk_it_posted', { junk_it_id: job.id })
    // A repost is a fresh publish — alert eligible pros the same way.
    notifyInBackground(c, fanoutJunkItToPros(c.env, job).then(() => undefined))
    return c.json({ junk_it: await shaped(c.env, job, { id: ownerId, role: c.get('role') }) }, 201)
  },
)

// POST /api/junk-it/:id/cancel — the owner's Delete. Dec 20, 2026
// (Gabriel's ruling): this is PERMANENT from the owner's side — the
// row lands on terminal 'cancelled', can never be reposted (see
// canRepostJunkIt), and no owner surface lists it again. The batch
// still closes the booking, bids, and offers in the same step.
// (Before Dec 20 it was a plain cancel of an active OR accepted
// request. p449 (audit C5/115): cancelJunkItTx cancels the booking in
// the same batch, and bidders / interested pros / the assigned pro are
// told (audit C36/149).
junkItRouter.post('/junk-it/:id/cancel', requireRole('homeowner', 'realtor'), async (c) => {
  const id = c.req.param('id')
  const existing = await getJunkItById(c.env.DB, id)
  if (!existing) return c.json({ error: 'Not found' }, 404)
  if (existing.owner_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  const gate = canCancelJunkIt(existing.status)
  if (!gate.ok) return c.json({ error: gate.error }, 409)
  const stakeholders = await listJunkItStakeholderProIds(c.env.DB, id)
  if (existing.pro_id) stakeholders.push(existing.pro_id)
  const cancelled = await cancelJunkItTx(c.env.DB, id, c.get('userId'))
  if (!cancelled) return c.json({ error: 'This Junk It request can no longer be cancelled.' }, 409)
  void recordAnalyticsEvent(c.env.DB, {
    event: 'junk_it_request_cancelled',
    path: 'app',
    role: c.get('role'),
    props: { junk_it_id: cancelled.id },
  })
  for (const proId of [...new Set(stakeholders)]) {
    await createNotification(c.env, proId, 'junk_it_cancelled', { junk_it_id: id })
  }
  return c.json({ ok: true, junk_it: await shaped(c.env, cancelled, { id: c.get('userId'), role: c.get('role') }) })
})

// POST /api/junk-it/:id/complete — p449 (audit C6/116): the SAME two
// steps as a normal job. The pro marks the work done (booking gets its
// pro_marked_done_at, homeowner is told); only then can the homeowner
// confirm, which is what actually completes the request + booking.
// Either side finishing alone is no longer possible.
junkItRouter.post('/junk-it/:id/complete', async (c) => {
  const id = c.req.param('id')
  const existing = await getJunkItById(c.env.DB, id)
  if (!existing) return c.json({ error: 'Not found' }, 404)
  const userId = c.get('userId')
  if (existing.owner_id !== userId && existing.pro_id !== userId) return c.json({ error: 'Forbidden' }, 403)
  const gate = canCompleteJunkIt(existing.status)
  if (!gate.ok) return c.json({ error: gate.error }, 409)
  const linkedBooking = await getJunkItBooking(c.env.DB, id)
  if (linkedBooking && existing.pro_id === userId) {
    // Pro step: mark done only. Idempotent like /bookings/:id/finish.
    if (!linkedBooking.pro_marked_done_at) {
      const marked = await c.env.DB.prepare(
        `UPDATE bookings SET status = 'in_progress', pro_marked_done_at = ?, updated_at = ?
         WHERE id = ? AND pro_id = ? AND pro_marked_done_at IS NULL
           AND status IN ('confirmed', 'in_progress')`,
      ).bind(new Date().toISOString(), linkedBooking.id, userId).run()
      if (Number(marked.meta?.changes ?? 0) !== 1) {
        return c.json({ error: 'This Junk It request could not be completed.' }, 409)
      }
      await createNotification(c.env, existing.owner_id, 'job_marked_finished', {
        booking_id: linkedBooking.id, junk_it_id: id,
      })
    }
    return c.json({ ok: true, pending_confirmation: true, junk_it: await shaped(c.env, existing, { id: userId, role: c.get('role') }) })
  }
  if (linkedBooking && existing.owner_id === userId && !linkedBooking.pro_marked_done_at) {
    return c.json({ error: "Your pro hasn't marked this job finished yet. You can confirm and close it once they do." }, 409)
  }
  const done = await completeJunkItTx(c.env.DB, id, userId)
  if (!done) return c.json({ error: 'This Junk It request could not be completed.' }, 409)
  void recordAnalyticsEvent(c.env.DB, {
    event: 'junk_it_request_completed',
    path: 'app',
    role: c.get('role'),
    props: { junk_it_id: done.id },
  })
  if (done.owner_id !== userId) {
    await createNotification(c.env, done.owner_id, 'junk_it_completed', { junk_it_id: done.id })
  } else if (done.pro_id) {
    await createNotification(c.env, done.pro_id, 'junk_it_completed', { junk_it_id: done.id })
  }
  // Completing from the Junk It screens completes the booking too, and
  // sends the same review prompts a booking completion sends.
  const booking = await completeJunkItBooking(c.env.DB, done.id)
  if (booking) {
    await createNotification(c.env, done.owner_id, 'review_request', { booking_id: booking.id })
    if (done.pro_id) {
      await createNotification(c.env, done.pro_id, 'review_request', { booking_id: booking.id })
    }
  }
  return c.json({ ok: true, junk_it: await shaped(c.env, done, { id: userId, role: c.get('role') }) })
})

// POST /api/junk-it/:id/offers — either side of a Junk It chat sends a price
// offer. While the request is open it is a counteroffer; after acceptance,
// only the winning pro can send one, and only as a request to RAISE the
// agreed price (kind 'increase') — the price itself never moves here.
junkItRouter.post(
  '/junk-it/:id/offers',
  rateLimit({ max: 40, windowMs: 60_000, key: 'junk-it-offer' }),
  async (c) => {
    const id = c.req.param('id')
    const callerId = c.get('userId')
    const row = await getJunkItById(c.env.DB, id)
    if (!row) return c.json({ error: 'Not found' }, 404)
    const b = await c.req.json().catch(() => ({})) as any
    const conversationId = typeof b.conversation_id === 'string' ? b.conversation_id : ''
    const amount = normalizeBidAmountCents(b.amount_cents)
    if (amount == null) return c.json({ error: 'Enter a price of at least $1.' }, 400)
    const isOwner = row.owner_id === callerId

    // Resolve the pro on the other side of this chat, and the one chat that
    // belongs to this request for that pair.
    let proId: string | null = null
    let expectedConversation: string | null = null
    if (isOwner) {
      const link = conversationId ? await findJunkItByConversation(c.env.DB, conversationId, id) : null
      if (!link || link.junk_it_id !== id) {
        return c.json({ error: 'This chat is not part of this Junk It request.' }, 400)
      }
      proId = link.pro_id
      expectedConversation = conversationId
    } else {
      proId = callerId
      const bid = await getJunkItBid(c.env.DB, id, callerId)
      if (!bid) {
        return c.json({ error: 'Place a bid first — then you can negotiate the price here.' }, 409)
      }
      expectedConversation = bid.conversation_id
    }
    if (!expectedConversation || conversationId !== expectedConversation) {
      return c.json({ error: 'This chat is not part of this Junk It request.' }, 403)
    }

    // p449 (audit C24/132): no negotiating across a block.
    if (await isBlockedEitherDirection(c.env.DB, callerId, isOwner ? proId! : row.owner_id)) {
      return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
    }

    let kind: 'counter' | 'increase' = 'counter'
    if (row.status === 'accepted') {
      if (isOwner || row.pro_id !== callerId) {
        return c.json({ error: 'This job already has its pro.' }, 409)
      }
      if (row.agreed_price_cents == null) {
        return c.json({ error: 'This job was accepted without a locked price.' }, 409)
      }
      if (amount <= row.agreed_price_cents) {
        return c.json({ error: 'A new price has to be higher than the agreed price.' }, 400)
      }
      kind = 'increase'
    } else {
      const gate = canAcceptJunkIt(row.status, row.expires_at)
      if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, acceptErrorStatus(gate.code))
    }

    await supersedePendingJunkItOffers(c.env.DB, conversationId, undefined, id)
    const offer = await createJunkItOffer(c.env.DB, {
      junk_it_id: id,
      conversation_id: conversationId,
      from_user_id: callerId,
      amount_cents: amount,
      kind,
    })
    // p449 (audit C32/143): the conditional insert refused -- the job
    // closed (or a twin offer landed) between the read and the write.
    if (!offer) {
      return c.json({ error: 'This Junk It request is no longer available.' }, 409)
    }
    const me = await getUserById(c.env.DB, callerId)
    const myProf = isOwner ? null : await getProProfile(c.env.DB, callerId)
    void recordAnalyticsEvent(c.env.DB, {
      event: 'junk_it_offer',
      path: 'app',
      role: c.get('role'),
      props: { junk_it_id: id, kind },
    })
    await createNotification(c.env, isOwner ? proId : row.owner_id, 'junk_it_offer', {
      junk_it_id: id,
      conversation_id: conversationId,
      amount_cents: amount,
      kind,
      from_name: myProf?.business_name || me?.full_name || 'The other side',
    })
    return c.json({ ok: true, offer: offerShape(offer) }, 201)
  },
)

// POST /api/junk-it/offers/:offerId/accept — the side that did NOT send the
// offer accepts it. A counteroffer acceptance assigns the job at that price
// through the same finalize step as accepting a bid; an increase acceptance
// is the homeowner approving a new locked price.
junkItRouter.post(
  '/junk-it/offers/:offerId/accept',
  rateLimit({ max: 20, windowMs: 60_000, key: 'junk-it-offer-accept' }),
  async (c) => {
    const callerId = c.get('userId')
    const offer = await getJunkItOffer(c.env.DB, c.req.param('offerId'))
    if (!offer) return c.json({ error: 'Not found' }, 404)
    const row = await getJunkItById(c.env.DB, offer.junk_it_id)
    if (!row) return c.json({ error: 'Not found' }, 404)
    const link = await findJunkItByConversation(c.env.DB, offer.conversation_id, offer.junk_it_id)
    const proId = offer.from_user_id === row.owner_id ? link?.pro_id : offer.from_user_id
    if (!proId) return c.json({ error: 'Not found' }, 404)
    const isParty = callerId === row.owner_id || callerId === proId
    if (!isParty || callerId === offer.from_user_id) return c.json({ error: 'Forbidden' }, 403)
    if (offer.status !== 'pending') return c.json({ error: 'This offer was already answered.' }, 409)
    // p454 (audit 153): offer create checked blocks (p449); accepting
    // one locks the price and the job, so it checks them too.
    if (await isBlockedEitherDirection(c.env.DB, row.owner_id, proId)) {
      return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
    }

    if (offer.kind === 'increase') {
      if (callerId !== row.owner_id || row.status !== 'accepted' || row.pro_id !== proId) {
        return c.json({ error: 'This price change can no longer be approved.' }, 409)
      }
      // p449 (audit C32/143): move the price FIRST and check it --
      // the old order flipped the offer, then silently reported ok
      // with the price unchanged when the job had completed meanwhile.
      const priced = await updateJunkItAgreedPrice(c.env.DB, row.id, offer.amount_cents)
      if (!priced) return c.json({ error: 'This price change can no longer be approved.' }, 409)
      const flipped = await setJunkItOfferStatus(c.env.DB, offer.id, 'accepted')
      if (!flipped) return c.json({ error: 'This offer was already answered.' }, 409)
      await updateJunkItBookingAmount(c.env.DB, row.id, offer.amount_cents)
      await supersedePendingJunkItOffersForRequest(c.env.DB, row.id, offer.id)
      void recordAnalyticsEvent(c.env.DB, {
        event: 'junk_it_price_updated',
        path: 'app',
        role: c.get('role'),
        props: { junk_it_id: row.id },
      })
      await createNotification(c.env, proId, 'junk_it_price_updated', {
        junk_it_id: row.id,
        conversation_id: offer.conversation_id,
        amount_cents: offer.amount_cents,
      })
      const fresh = (await getJunkItById(c.env.DB, row.id)) || row
      return c.json({ ok: true, junk_it: await shaped(c.env, fresh, { id: callerId, role: c.get('role') }) })
    }

    const gate = canAcceptJunkIt(row.status, row.expires_at)
    if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, acceptErrorStatus(gate.code))
    const claimed = await finalizeAccept(c.env, row, proId, offer.amount_cents, offer.id)
    if (!claimed) {
      return c.json({ error: 'You already chose a pro for this job.', code: 'already_accepted' }, 409)
    }
    void recordAnalyticsEvent(c.env.DB, {
      event: 'junk_it_request_accepted',
      path: 'app',
      role: c.get('role'),
      props: { junk_it_id: row.id },
    })
    await createNotification(c.env, proId, 'junk_it_chosen', {
      junk_it_id: row.id,
      conversation_id: offer.conversation_id,
      amount_cents: offer.amount_cents,
    })
    const others = (await listJunkItInterests(c.env.DB, row.id)).filter((r) => r.pro_id !== proId)
    for (const other of others) {
      await createNotification(c.env, other.pro_id, 'junk_it_not_chosen', { junk_it_id: row.id })
    }
    if (offer.from_user_id === row.owner_id) {
      // The homeowner sent this offer and the pro accepted it: the homeowner
      // hears that their price is the locked deal.
      const proUser = await getUserById(c.env.DB, proId)
      const prof = await getProProfile(c.env.DB, proId)
      await createNotification(c.env, row.owner_id, 'junk_it_offer_accepted', {
        junk_it_id: row.id,
        conversation_id: offer.conversation_id,
        amount_cents: offer.amount_cents,
        from_name: prof?.business_name || proUser?.full_name || 'The pro',
      })
    }
    return c.json({
      ok: true,
      junk_it: await shaped(c.env, claimed, { id: callerId, role: c.get('role') }),
      conversation_id: offer.conversation_id,
    })
  },
)

// POST /api/junk-it/offers/:offerId/decline — either side can end a pending
// offer (the maker is withdrawing it). Declining an increase leaves the
// agreed price exactly where it was.
junkItRouter.post(
  '/junk-it/offers/:offerId/decline',
  rateLimit({ max: 20, windowMs: 60_000, key: 'junk-it-offer-decline' }),
  async (c) => {
    const callerId = c.get('userId')
    const offer = await getJunkItOffer(c.env.DB, c.req.param('offerId'))
    if (!offer) return c.json({ error: 'Not found' }, 404)
    const row = await getJunkItById(c.env.DB, offer.junk_it_id)
    if (!row) return c.json({ error: 'Not found' }, 404)
    const link = await findJunkItByConversation(c.env.DB, offer.conversation_id, offer.junk_it_id)
    const proId = offer.from_user_id === row.owner_id ? link?.pro_id : offer.from_user_id
    if (!proId) return c.json({ error: 'Not found' }, 404)
    if (callerId !== row.owner_id && callerId !== proId) return c.json({ error: 'Forbidden' }, 403)
    if (offer.status !== 'pending') return c.json({ error: 'This offer was already answered.' }, 409)
    // p454 (audit 153): declining notifies the other side -- no new
    // contact across a block either.
    if (await isBlockedEitherDirection(c.env.DB, row.owner_id, proId)) {
      return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
    }
    const flipped = await setJunkItOfferStatus(c.env.DB, offer.id, 'declined')
    if (!flipped) return c.json({ error: 'This offer was already answered.' }, 409)
    const me = await getUserById(c.env.DB, callerId)
    const myProf = callerId === proId ? await getProProfile(c.env.DB, callerId) : null
    await createNotification(c.env, callerId === row.owner_id ? proId : row.owner_id, 'junk_it_offer_declined', {
      junk_it_id: row.id,
      conversation_id: offer.conversation_id,
      amount_cents: offer.amount_cents,
      kind: offer.kind,
      agreed_price_cents: row.agreed_price_cents ?? null,
      from_name: myProf?.business_name || me?.full_name || 'The other side',
    })
    return c.json({ ok: true })
  },
)

// GET /api/junk-it/conversation/:conversationId/offers — the chat's Junk It
// negotiation: the request summary plus every offer, oldest first. Parties
// only. The agreed price is shown to the owner and the winning pro; a pro
// still negotiating sees their own bid, never the other side's numbers.
junkItRouter.get('/junk-it/conversation/:conversationId/offers', async (c) => {
  const conversationId = c.req.param('conversationId')
  const callerId = c.get('userId')
  const conv = await getConversation(c.env.DB, conversationId)
  if (!conv) return c.json({ error: 'Not found' }, 404)
  if (!isConversationParty(conv, callerId)) return c.json({ error: 'Forbidden' }, 403)
  const wanted = c.req.query('junk_it_id') || undefined
  const link = await findJunkItByConversation(c.env.DB, conversationId, wanted)
  if (!link) return c.json({ junk_it: null, offers: [], junk_it_ids: [] })
  const row = await getJunkItById(c.env.DB, link.junk_it_id)
  if (!row) return c.json({ junk_it: null, offers: [], junk_it_ids: [] })
  const offers = await listJunkItOffers(c.env.DB, conversationId, row.id)
  const seesPrice = callerId === row.owner_id || callerId === row.pro_id
  const bid = callerId === link.pro_id ? await getJunkItBid(c.env.DB, row.id, link.pro_id) : null
  return c.json({
    junk_it: {
      id: row.id,
      status: row.status,
      description: row.description || '',
      owner_id: row.owner_id,
      pro_id: link.pro_id,
      winner_id: row.pro_id,
      agreed_price_cents: seesPrice ? row.agreed_price_cents ?? null : null,
      expires_at: row.expires_at,
      my_bid: bid ? bidShape(bid) : null,
    },
    offers: offers.map(offerShape),
    junk_it_ids: await listJunkItIdsByConversation(c.env.DB, conversationId),
  })
})
