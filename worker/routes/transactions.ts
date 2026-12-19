// Module 14 — Realtor advanced: per-deal workspace, checklist, deadlines, inspection→project,
// branded client portal (tokenized public view). Mounted at /api root.

import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import type { D1Database } from '@cloudflare/workers-types'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { hashToken, generateToken, readSessionToken } from '../auth/session'
import { optionalSessionUserId } from '../auth/optionalSession'
import { geocode } from '../services/geocode'
import {
  listTransactions, getTransaction, createTransaction, getChecklist, addChecklistItem,
  getClient, setChecklistItemDoneForRealtor, getDeadlines, addDeadline, setDeadlineDone,
  updateTransactionStatus, getInspectionItems, addInspectionItem,
  updateTransactionDetails, deleteTransaction, updateChecklistItemLabel,
  deleteChecklistItem, updateDeadlineDetails, deleteDeadline,
  getActivePortalToken, insertPortalTokenIfNoActive, portalAccessEnded, linkInspectionToProject, updateInspectionItem, deleteInspectionItem, replacePortalToken, revokePortalTokensForTransaction,
  seedChecklistTemplate, listRealtorListings, setChecklistOrder,
  getTransactionByPortalToken, createProject, nowIso, getRealtorProfile, getSessionByTokenHash,
  listTransactionPhotos, addTransactionPhoto, deleteTransactionPhoto,
  reorderTransactionPhotos, setTransactionCover, getMediaByKey,
} from '../db/queries'
import { releaseMediaKeys } from '../services/orphanMedia'
import { DEAL_SIDES, FORM_LABEL_MAX, isValidDateString } from '../services/realtorForms'
import { recordPortalView } from '../db/insights'
import { fanoutProjectToPros } from '../services/projectFanout'

export const transactionsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
transactionsRouter.use('/transactions', sessionGuard, requireRole('realtor'), requireActiveSubscription)
transactionsRouter.use('/transactions/*', sessionGuard, requireRole('realtor'), requireActiveSubscription)


// A new upcoming deadline may not sit in the past. The app sends its IANA
// timezone so "today" means the realtor's today, not the server's. Existing
// (historical/overdue) rows are never touched by this guard — it only runs
// when a NEW date is being set.
function dateInTz(d: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
  } catch {
    return d.toISOString().slice(0, 10)
  }
}

function dueDateIsPast(dueAt: string, tzRaw: unknown): boolean {
  const tz = typeof tzRaw === 'string' && tzRaw ? tzRaw : 'UTC'
  const today = dateInTz(new Date(), tz)
  if (/^\d{4}-\d{2}-\d{2}$/.test(dueAt)) return dueAt < today
  const when = new Date(dueAt)
  if (Number.isNaN(when.getTime())) return false
  return dateInTz(when, tz) < today
}

async function ownTx(c: any) {
  const tx = await getTransaction(c.env.DB, c.req.param('id'))
  if (!tx || tx.realtor_id !== c.get('userId')) return null
  return tx
}

async function buildPortalPayload(db: D1Database, tx: any) {
  const [checklist, deadlines, inspection, client, prof] = await Promise.all([
    getChecklist(db, tx.id),
    getDeadlines(db, tx.id),
    getInspectionItems(db, tx.id),
    tx.client_id ? getClient(db, tx.client_id) : Promise.resolve(null),
    getRealtorProfile(db, tx.realtor_id),
  ])
  const clientName = String(client?.name ?? '').trim()
  return {
    property_address: tx.property_address,
    title: tx.title ?? null,
    side: tx.side ?? null,
    status: tx.status,
    client_first_name: clientName ? clientName.split(/\s+/)[0] : null,
    agent: prof
      ? {
          name: prof.full_name ?? null,
          brokerage: prof.brokerage ?? null,
          photo_key: prof.photo_key ?? null,
          email: prof.public_email ?? null,
          website: prof.website ?? null,
          phone: prof.show_phone ? (prof.public_phone ?? null) : null,
        }
      : null,
    checklist: checklist.map((i: any) => ({ label: i.label, is_complete: !!i.is_complete })),
    deadlines: deadlines.map((d: any) => ({ kind: d.kind, label: d.label, due_at: d.due_at, is_done: !!d.is_done })),
    repairs: inspection.map((i: any) => ({ finding: i.finding, status: i.status })),
  }
}

transactionsRouter.get('/transactions', async (c) => {
  return c.json({ transactions: await listTransactions(c.env.DB, c.get('userId')) })
})

const DEADLINE_KINDS = ['inspection', 'appraisal', 'financing', 'closing', 'custom']
// #203: a bad side used to reach the table CHECK and 500; dates and
// deadline kinds are validated at the routes below.

transactionsRouter.post('/transactions', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  // Property address is optional: a transaction can be started before the
  // property is known (the title carries the client + type until then).
  // Client is OPTIONAL (Dec 16 contract, restored by p458): a client
  // is validated only when one is sent. The p135 client-required
  // gate was never part of this repo branch -- it lives only on
  // hold/p135-client-required. Deploy copies are built straight
  // from this branch; there is no strip step.
  if (b.client_id) {
    const client = await getClient(c.env.DB, String(b.client_id))
    if (!client || client.realtor_id !== c.get('userId')) return c.json({ error: 'Invalid client' }, 400)
  }
  let listingId: string | undefined
  if (b.listing_id) {
    const listings = await listRealtorListings(c.env.DB, c.get('userId'))
    if (!(listings ?? []).some((l: any) => l.id === String(b.listing_id))) {
      return c.json({ error: 'Invalid listing' }, 400)
    }
    listingId = String(b.listing_id)
  }
  // #203: a bad side is a clean 400 here, not a CHECK-constraint 500.
  if (b.side && !DEAL_SIDES.includes(String(b.side))) {
    return c.json({ error: 'Invalid side' }, 400)
  }
  if (Array.isArray(b.deadlines)) {
    for (const d of b.deadlines) {
      if (d?.due_at && !isValidDateString(d.due_at)) {
        return c.json({ error: 'Dates must be valid dates.' }, 400)
      }
      if (d?.due_at && dueDateIsPast(String(d.due_at), b.tz)) {
        return c.json({ error: 'Dates must be today or later.' }, 400)
      }
    }
  }
  const salePriceRaw = b.sale_price_cents != null && Number.isFinite(Number(b.sale_price_cents))
    ? Math.round(Number(b.sale_price_cents)) : undefined
  const salePrice = salePriceRaw != null && salePriceRaw > 0 ? salePriceRaw : undefined
  const id = await createTransaction(c.env.DB, {
    realtor_id: c.get('userId'), client_id: b.client_id ? String(b.client_id) : undefined,
    property_address: String(b.property_address ?? '').trim(), side: b.side ? String(b.side) : undefined,
    title: b.title ? String(b.title).trim() || undefined : undefined,
    sale_price_cents: salePrice, listing_id: listingId,
  })
  // Setup dates the realtor entered (including the closing date) become real
  // deadlines — entered once, never duplicated by hand afterwards.
  if (Array.isArray(b.deadlines)) {
    const seenKinds = new Set<string>()
    for (const d of b.deadlines) {
      const kind = String(d?.kind ?? '')
      if (!DEADLINE_KINDS.includes(kind) || !d?.due_at || seenKinds.has(kind)) continue
      seenKinds.add(kind)
      await addDeadline(c.env.DB, id, kind, String(d.due_at), d.label ? String(d.label) : undefined)
    }
  }
  // Starter checklist for the transaction type (suggestions, fully editable).
  const template = b.template ? String(b.template) : (b.side ? String(b.side) : '')
  if (['buyer', 'seller', 'both'].includes(template)) {
    await seedChecklistTemplate(c.env.DB, id, template)
  }
  return c.json({ id }, 201)
})

// Add the starter checklist to an existing transaction (never duplicates or
// overwrites items that are already there).
transactionsRouter.post('/transactions/:id/apply-template', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  const template = String(b.template ?? tx.side ?? '')
  if (!['buyer', 'seller', 'both'].includes(template)) {
    return c.json({ error: 'Unknown template' }, 400)
  }
  const added = await seedChecklistTemplate(c.env.DB, tx.id, template)
  return c.json({ added })
})

// Full workspace for a deal.
transactionsRouter.get('/transactions/:id', async (c) => {
  const tx = await ownTx(c)
  if (!tx) return c.json({ error: 'Not found' }, 404)
  const [checklist, deadlines, inspection, photos] = await Promise.all([
    getChecklist(c.env.DB, tx.id), getDeadlines(c.env.DB, tx.id), getInspectionItems(c.env.DB, tx.id),
    listTransactionPhotos(c.env.DB, tx.id),
  ])
  return c.json({ transaction: tx, checklist, deadlines, inspection_items: inspection, photos })
})

// Realtor-only portal preview payload for in-app dashboards (no token required).
transactionsRouter.get('/transactions/:id/portal-preview', async (c) => {
  const tx = await ownTx(c)
  if (!tx) return c.json({ error: 'Not found' }, 404)
  const payload = await buildPortalPayload(c.env.DB, tx)
  const link = await c.env.DB.prepare(
    'SELECT 1 FROM portal_tokens WHERE transaction_id = ? AND expires_at > ?',
  ).bind(tx.id, nowIso()).first()
  return c.json({ ...payload, has_active_link: !!link && !portalAccessEnded(tx) })
})

// Checklist
transactionsRouter.get('/transactions/:id/checklist', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  return c.json({ checklist: await getChecklist(c.env.DB, tx.id) })
})
transactionsRouter.post('/transactions/:id/checklist', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  if (b.toggle_id !== undefined) {
    const ok = await setChecklistItemDoneForRealtor(c.env.DB, String(b.toggle_id), !!b.done, c.get('userId'))
    if (!ok) return c.json({ error: 'Not found' }, 404)
    return c.json({ ok: true })
  }
  if (!String(b.label ?? '').trim()) return c.json({ error: 'Label required' }, 400)
  const id = await addChecklistItem(c.env.DB, tx.id, String(b.label).trim(), b.assignee ? String(b.assignee) : undefined, b.kind ? String(b.kind) : undefined)
  return c.json({ id }, 201)
})

// Deadlines
transactionsRouter.get('/transactions/:id/deadlines', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  return c.json({ deadlines: await getDeadlines(c.env.DB, tx.id) })
})
transactionsRouter.post('/transactions/:id/deadlines', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  if (b.toggle_id !== undefined) {
    const ok = await setDeadlineDone(c.env.DB, String(b.toggle_id), !!b.done, c.get('userId'))
    if (!ok) return c.json({ error: 'Not found' }, 404)
    return c.json({ ok: true })
  }
  if (!b.due_at || !b.kind) return c.json({ error: 'kind and due_at required' }, 400)
  // #203: only real deadline kinds, only real dates.
  if (!DEADLINE_KINDS.includes(String(b.kind))) return c.json({ error: 'Invalid kind' }, 400)
  if (!isValidDateString(b.due_at)) return c.json({ error: 'Invalid date' }, 400)
  if (b.label != null && String(b.label).length > FORM_LABEL_MAX) {
    return c.json({ error: 'Label is too long' }, 400)
  }
  const recordDone = b.done === true
  if (!recordDone && dueDateIsPast(String(b.due_at), b.tz)) {
    return c.json({ error: 'Pick a date that is today or later.' }, 400)
  }
  const id = await addDeadline(c.env.DB, tx.id, String(b.kind), String(b.due_at), b.label ? String(b.label) : undefined)
  if (recordDone) await setDeadlineDone(c.env.DB, id, true, c.get('userId'))
  return c.json({ id }, 201)
})

transactionsRouter.patch('/transactions/:id', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  const hasDetails = b.property_address !== undefined || b.side !== undefined
    || b.title !== undefined || b.sale_price_cents !== undefined
    || b.client_id !== undefined || b.listing_id !== undefined
  if (!hasDetails && !b.status) return c.json({ error: 'Nothing to update' }, 400)
  if (b.client_id) {
    const client = await getClient(c.env.DB, String(b.client_id))
    if (!client || client.realtor_id !== c.get('userId')) return c.json({ error: 'Invalid client' }, 400)
  }
  // #203: same side rule as create.
  if (b.side && !DEAL_SIDES.includes(String(b.side))) {
    return c.json({ error: 'Invalid side' }, 400)
  }
  if (b.listing_id) {
    const listings = await listRealtorListings(c.env.DB, c.get('userId'))
    if (!(listings ?? []).some((l: any) => l.id === String(b.listing_id))) {
      return c.json({ error: 'Invalid listing' }, 400)
    }
  }
  // #204: validate the status half BEFORE writing the details half —
  // a bad status used to error after the details had already saved,
  // reporting failure for a save that partly happened.
  if (b.status && !['active', 'closed', 'cancelled'].includes(String(b.status))) {
    return c.json({ error: 'Invalid status' }, 400)
  }
  if (hasDetails) {
    const ok = await updateTransactionDetails(c.env.DB, tx.id, c.get('userId'), {
      property_address: b.property_address !== undefined ? String(b.property_address).trim() : undefined,
      side: b.side !== undefined ? (b.side ? String(b.side) : null) : undefined,
      title: b.title !== undefined ? (b.title ? String(b.title).trim() || null : null) : undefined,
      sale_price_cents: b.sale_price_cents !== undefined
        ? (b.sale_price_cents != null && Number.isFinite(Number(b.sale_price_cents)) && Number(b.sale_price_cents) > 0
          ? Math.round(Number(b.sale_price_cents)) : null)
        : undefined,
      client_id: b.client_id !== undefined ? (b.client_id ? String(b.client_id) : null) : undefined,
      listing_id: b.listing_id !== undefined ? (b.listing_id ? String(b.listing_id) : null) : undefined,
    })
    if (!ok) return c.json({ error: 'Could not update transaction' }, 400)
  }
  if (b.status) {
    const ok = await updateTransactionStatus(c.env.DB, tx.id, String(b.status), c.get('userId'))
    if (!ok) return c.json({ error: 'Invalid status' }, 400)
  }
  return c.json({ ok: true })
})

transactionsRouter.delete('/transactions/:id', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const photos = await listTransactionPhotos(c.env.DB, tx.id)
  await deleteTransaction(c.env.DB, tx.id, c.get('userId'))
  // #195/#196: the deal's photos and cover go unless something else uses them.
  await releaseMediaKeys(c.env, [tx.cover_key, ...photos.map((ph: any) => String(ph.key))])
  return c.json({ ok: true })
})

// Reorder the checklist: the client sends the full ordered id list.
transactionsRouter.post('/transactions/:id/checklist/order', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  const ids = Array.isArray(b.ids) ? b.ids.map((x: unknown) => String(x)).slice(0, 200) : []
  if (!ids.length) return c.json({ error: 'ids required' }, 400)
  await setChecklistOrder(c.env.DB, tx.id, ids)
  return c.json({ ok: true })
})

transactionsRouter.patch('/transactions/:id/checklist/:itemId', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  if (!String(b.label ?? '').trim()) return c.json({ error: 'Label required' }, 400)
  const ok = await updateChecklistItemLabel(c.env.DB, c.req.param('itemId'), c.get('userId'), String(b.label).trim(), tx.id)
  if (!ok) return c.json({ error: 'Not found' }, 404)
  return c.json({ ok: true })
})

transactionsRouter.delete('/transactions/:id/checklist/:itemId', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const ok = await deleteChecklistItem(c.env.DB, c.req.param('itemId'), c.get('userId'), tx.id)
  if (!ok) return c.json({ error: 'Not found' }, 404)
  return c.json({ ok: true })
})

transactionsRouter.patch('/transactions/:id/deadlines/:itemId', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  // #203: kind and date are validated on edit too, not just on create.
  if (b.kind !== undefined && !DEADLINE_KINDS.includes(String(b.kind))) {
    return c.json({ error: 'Invalid kind' }, 400)
  }
  if (b.due_at !== undefined && !isValidDateString(b.due_at)) {
    return c.json({ error: 'Invalid date' }, 400)
  }
  if (b.due_at !== undefined && dueDateIsPast(String(b.due_at), b.tz)) {
    const rows = await getDeadlines(c.env.DB, tx.id)
    const existing = (rows ?? []).find((d: any) => d.id === c.req.param('itemId'))
    if (!existing?.is_done) {
      return c.json({ error: 'Pick a date that is today or later.' }, 400)
    }
  }
  const ok = await updateDeadlineDetails(c.env.DB, c.req.param('itemId'), c.get('userId'), {
    label: b.label !== undefined ? (String(b.label).trim() || null) : undefined,
    due_at: b.due_at !== undefined ? String(b.due_at) : undefined,
    kind: b.kind !== undefined ? String(b.kind) : undefined,
  }, tx.id)
  if (!ok) return c.json({ error: 'Not found' }, 400)
  return c.json({ ok: true })
})

transactionsRouter.delete('/transactions/:id/deadlines/:itemId', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const ok = await deleteDeadline(c.env.DB, c.req.param('itemId'), c.get('userId'), tx.id)
  if (!ok) return c.json({ error: 'Not found' }, 404)
  return c.json({ ok: true })
})

// Inspection items → convert a finding into a repair project routed to pros (module 2).
transactionsRouter.post('/transactions/:id/inspection-items', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  if (!String(b.finding ?? '').trim()) return c.json({ error: 'Finding required' }, 400)
  const itemId = await addInspectionItem(c.env.DB, tx.id, String(b.finding).trim(), b.severity ? String(b.severity) : undefined)

  let projectId: string | undefined
  if (b.create_project) {
    const point = await geocode(c.env, tx.property_address)
    const project = await createProject(c.env.DB, {
      owner_id: c.get('userId'),
      on_behalf_of_client_id: tx.client_id || null,
      title: 'Repair: ' + String(b.finding).trim(),
      description: b.description ? String(b.description) : String(b.finding),
      category: b.category ? String(b.category) : 'Handyman',
      address: tx.property_address, lat: point?.lat ?? null, lng: point?.lng ?? null,
    })
    projectId = project.id
    await linkInspectionToProject(c.env.DB, itemId, projectId)
    c.executionCtx.waitUntil(
      fanoutProjectToPros(c.env, project).catch((err) => {
        console.error('[transactions] inspection project fan-out failed', err)
      }),
    )
  }
  return c.json({ id: itemId, project_id: projectId }, 201)
})


// #210: inspection findings can be edited, marked fixed (or reopened),
// and deleted — before this, a typo was permanent and a fixed finding
// showed "Open" to the client forever.
transactionsRouter.patch('/transactions/:id/inspection-items/:itemId', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const b = await c.req.json().catch(() => ({})) as any
  if (b.finding !== undefined && !String(b.finding ?? '').trim()) {
    return c.json({ error: 'Finding required' }, 400)
  }
  if (b.status !== undefined && !['open', 'resolved'].includes(String(b.status))) {
    return c.json({ error: 'Invalid status' }, 400)
  }
  const ok = await updateInspectionItem(c.env.DB, c.req.param('itemId'), tx.id, {
    finding: b.finding !== undefined ? String(b.finding).trim() : undefined,
    severity: b.severity !== undefined ? (b.severity ? String(b.severity) : null) : undefined,
    status: b.status !== undefined ? String(b.status) : undefined,
  })
  if (!ok) return c.json({ error: 'Not found' }, 404)
  return c.json({ ok: true })
})

transactionsRouter.delete('/transactions/:id/inspection-items/:itemId', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const ok = await deleteInspectionItem(c.env.DB, c.req.param('itemId'), tx.id)
  if (!ok) return c.json({ error: 'Not found' }, 404)
  return c.json({ ok: true })
})

// Client Progress link tokens are looked up by SHA-256 hash (unchanged). So
// the SAME link can be handed back to its realtor for sharing/previewing, the
// token is also stored encrypted under a server-side key (AES-GCM,
// PORTAL_LINK_KEY) that never touches the database: a database leak alone
// yields neither usable links (hashes) nor recoverable tokens (ciphertext
// without the key). Only the authenticated owning realtor can recover a link,
// and only explicit replacement, revocation, or expiry invalidates one.
function b64EncodeBytes(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += String.fromCharCode(b)
  return btoa(out)
}
function b64DecodeBytes(text: string): Uint8Array {
  const bin = atob(text)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
async function portalLinkKey(env: Env): Promise<CryptoKey | null> {
  const raw = String(env.PORTAL_LINK_KEY || '').trim()
  if (!raw) return null
  try {
    return await crypto.subtle.importKey('raw', b64DecodeBytes(raw), 'AES-GCM', false, ['encrypt', 'decrypt'])
  } catch {
    return null
  }
}
async function encryptPortalToken(env: Env, token: string): Promise<string | null> {
  const key = await portalLinkKey(env)
  if (!key) return null
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token)),
  )
  const packed = new Uint8Array(iv.length + ct.length)
  packed.set(iv)
  packed.set(ct, iv.length)
  return b64EncodeBytes(packed)
}
async function decryptPortalToken(env: Env, stored: string | null): Promise<string | null> {
  if (!stored) return null
  const key = await portalLinkKey(env)
  if (!key) return null
  try {
    const packed = b64DecodeBytes(stored)
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0, 12) }, key, packed.slice(12))
    return new TextDecoder().decode(pt)
  } catch {
    return null
  }
}

// Branded Client Progress link. Default: hand back the transaction's current
// link when one is active — sharing and previewing never invalidate the link
// the client already has. A replacement is minted only when the realtor
// explicitly asks (body { replace: true }); revocation and expiry are the
// other two ways a link dies.
// Property photos — private to the realtor's workspace. They are never added
// to the public profile, the listings, or the client progress payload.
transactionsRouter.post('/transactions/:id/photos', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const { key } = await c.req.json().catch(() => ({})) as any
  if (!key) return c.json({ error: 'key required' }, 400)
  const media = await getMediaByKey(c.env.DB, String(key))
  if (!media || media.owner_id !== c.get('userId')) {
    return c.json({ error: 'Invalid media upload' }, 400)
  }
  if (!(media.mime || '').startsWith('image/')) {
    return c.json({ error: 'Transaction photos must be images' }, 415)
  }
  // p455 (audit 194): kind check. Deal photos are private; only a
  // 'transaction'-purpose upload may attach. A public-purpose photo
  // (profile/portfolio) attached here would be readable by anyone
  // holding the file link, outside the deal's privacy.
  if ((media.purpose || '') !== 'transaction') {
    return c.json({ error: 'That photo was uploaded for a different use. Upload it again here.' }, 400)
  }
  // p455 (audit 193): no route-level count — the cap is enforced
  // atomically inside addTransactionPhoto; null means the deal is full.
  const id = await addTransactionPhoto(c.env.DB, tx.id, String(key))
  if (!id) {
    return c.json({ error: 'A purchase or sale can have up to 10 photos' }, 400)
  }
  const fresh = await getTransaction(c.env.DB, tx.id)
  return c.json({ ok: true, id, cover_key: fresh?.cover_key ?? null })
})

transactionsRouter.put('/transactions/:id/photos/order', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const { photo_ids } = await c.req.json().catch(() => ({})) as any
  if (!Array.isArray(photo_ids) || photo_ids.length === 0) return c.json({ error: 'photo_ids required' }, 400)
  await reorderTransactionPhotos(c.env.DB, tx.id, photo_ids.map(String))
  return c.json({ ok: true })
})

transactionsRouter.post('/transactions/:id/photos/cover', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const { photo_id } = await c.req.json().catch(() => ({})) as any
  const photos = await listTransactionPhotos(c.env.DB, tx.id)
  const photo = photos.find((ph: any) => String(ph.id) === String(photo_id))
  if (!photo) return c.json({ error: 'Photo not found' }, 404)
  await setTransactionCover(c.env.DB, tx.id, String(photo.key))
  return c.json({ ok: true, cover_key: String(photo.key) })
})

transactionsRouter.delete('/transactions/:id/photos/:photoId', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  const key = await deleteTransactionPhoto(c.env.DB, c.req.param('photoId'), c.get('userId'))
  if (!key) return c.json({ error: 'Photo not found' }, 404)
  await releaseMediaKeys(c.env, [key]) // #196
  return c.json({ ok: true })
})

transactionsRouter.post('/transactions/:id/portal-link', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  // #187: never mint (or hand back) a link the public door will refuse
  // on sight — the deal's 30-day post-close window has already ended.
  if (portalAccessEnded(tx)) {
    return c.json({ error: 'This deal ended over 30 days ago, so its Client Progress link has closed. A new link cannot be created for it.' }, 409)
  }
  const origin = String(c.env.PUBLIC_ORIGIN || '').replace(/\/$/, '')
    || (() => { const u = new URL(c.req.url); return u.protocol + '//' + u.host })()
  const body = (await c.req.json().catch(() => ({}))) as { replace?: boolean }
  if (!body?.replace) {
    const active = await getActivePortalToken(c.env.DB, tx.id)
    if (active) {
      const raw = await decryptPortalToken(c.env, active.token_ciphertext)
      if (raw) return c.json({ url: origin + '/portal?token=' + raw, expires_at: active.expires_at })
      // The active link predates recoverable storage (or the key is
      // unavailable). It still works for the client — never rotate it
      // silently; the realtor must explicitly choose a replacement.
      return c.json({ error: 'link_not_recoverable' }, 409)
    }
  }
  if (body?.replace) {
    const token = generateToken()
    const ciphertext = await encryptPortalToken(c.env, token)
    const expires = await replacePortalToken(c.env.DB, tx.id, await hashToken(token), ciphertext)
    return c.json({ url: origin + '/portal?token=' + token, expires_at: expires })
  }
  // p362: first link, minted only while none is active. If a racing share
  // won, hand back the winner's link — never a link the winner replaced.
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = generateToken()
    const ciphertext = await encryptPortalToken(c.env, token)
    const expires = await insertPortalTokenIfNoActive(c.env.DB, tx.id, await hashToken(token), ciphertext)
    if (expires) return c.json({ url: origin + '/portal?token=' + token, expires_at: expires })
    const winner = await getActivePortalToken(c.env.DB, tx.id)
    if (winner) {
      const raw = await decryptPortalToken(c.env, winner.token_ciphertext)
      if (raw) return c.json({ url: origin + '/portal?token=' + raw, expires_at: winner.expires_at })
      return c.json({ error: 'link_not_recoverable' }, 409)
    }
    // The winner was revoked between the write and the re-read; try again.
  }
  return c.json({ error: 'link_not_recoverable' }, 409)
})

// Rotate/revoke any previously issued portal links for this transaction.
transactionsRouter.delete('/transactions/:id/portal-link', async (c) => {
  const tx = await ownTx(c); if (!tx) return c.json({ error: 'Not found' }, 404)
  await revokePortalTokensForTransaction(c.env.DB, tx.id)
  return c.json({ ok: true })
})

// p235: optional viewer for portal-view counting (the realtor previewing
// their own client page must not inflate the count).
async function optionalPortalViewerId(c: any): Promise<string | null> {
  // #73: full-strength optional check (shared helper).
  return optionalSessionUserId(c.env.DB, readSessionToken(c))
}

// Public, tokenized, read-mostly client view.
transactionsRouter.get('/portal/:token', async (c) => {
  const hash = await hashToken(c.req.param('token'))
  const tx = await getTransactionByPortalToken(c.env.DB, hash)
  if (!tx) {
    const expired = await c.env.DB.prepare(
      'SELECT 1 FROM portal_tokens WHERE token_hash = ? AND expires_at IS NOT NULL AND expires_at <= ?',
    ).bind(hash, nowIso()).first()
    return c.json({ error: expired ? 'Link expired' : 'Invalid link' }, expired ? 410 : 404)
  }
  // p235: count this Client Progress view for the owning realtor
  // (deduped per link per viewer per day; the realtor's own previews excluded).
  await recordPortalView(c.env.DB, hash, tx.realtor_id, {
    viewerId: await optionalPortalViewerId(c),
    ip: c.req.header('CF-Connecting-IP') ?? null,
    userAgent: c.req.header('User-Agent') ?? null,
    fingerprintKey: c.env.SESSION_HMAC_KEY,
  })
  return c.json(await buildPortalPayload(c.env.DB, tx))
})
