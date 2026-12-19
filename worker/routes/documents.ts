// Invoices & Estimates for Pros — "documents". Mounted at /api root.
// In-app customers get the document as a card in their chat (same pattern as
// appointment proposals); outside customers get a secure token link.
// WorkinPros never processes the money: the payment flow is
// customer "I've Paid" -> payment_reported -> pro confirms -> paid.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { rateLimit } from '../middleware/rateLimit'
import { createNotification, notifyInBackground } from '../services/notify'
import { sendEmailBestEffort, brandShell, escapeHtml } from '../services/email'
import { uuid } from '../db/queries'
import {
  computeTotals, displayStatus, docLabel, getDocumentRow, getDocumentItems, todayCivil,
  getProPaymentLinks, shapeDocument,
  assignNumber, sha256Hex, newPublicToken, generateDocumentPdf, money, fmtDate,
  todayUtc, addDays, type DocItemInput,
} from '../services/documents'
import { readDocumentPdfLink, signDocumentPdfLink } from '../services/documentPdfLink'
import { isBlockedEitherDirection } from '../services/blocks'
import { docSendRecipientAllowed, recordDocSendRecipient } from '../services/docSendCap'

export const documentsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

documentsRouter.use('/documents', sessionGuard)
documentsRouter.use('/documents/*', sessionGuard)
documentsRouter.use('/conversations/:id/documents', sessionGuard)

// ---------- helpers ----------

export const DOC_MAX_ITEMS = 100
export const DOC_MAX_QUANTITY = 10_000
export const DOC_MAX_UNIT_PRICE_CENTS = 100_000_000 // $1,000,000 per line

function cleanItems(raw: any): DocItemInput[] | null {
  if (!Array.isArray(raw)) return null
  // p449 (audit C34/146): count, quantity, and price are bounded, and
  // non-finite numbers (Infinity used to sail through) are rejected.
  if (raw.length > DOC_MAX_ITEMS) return null
  const items: DocItemInput[] = []
  for (const it of raw) {
    const description = String(it?.description ?? '').trim()
    const quantity = Number(it?.quantity)
    const unit = Number(it?.unit_price_cents)
    if (!description) return null
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > DOC_MAX_QUANTITY) return null
    if (!Number.isFinite(unit) || unit < 0 || unit > DOC_MAX_UNIT_PRICE_CENTS) return null
    items.push({ description: description.slice(0, 200), quantity, unit_price_cents: Math.round(unit) })
  }
  return items
}

async function replaceItems(db: D1Database, documentId: string, items: DocItemInput[]): Promise<void> {
  await db.prepare('DELETE FROM document_items WHERE document_id = ?').bind(documentId).run()
  for (let i = 0; i < items.length; i++) {
    await db
      .prepare('INSERT INTO document_items (id, document_id, description, quantity, unit_price_cents, position) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(uuid(), documentId, items[i].description, items[i].quantity, items[i].unit_price_cents, i)
      .run()
  }
}

/** p449 (audit C14/123): item replacement for the PATCH path, as ONE
 *  batch, every statement guarded on the document still being a draft.
 *  A send landing mid-edit can no longer have its items swapped out
 *  from under the customer, and a mid-way failure cannot leave a
 *  document with partial items but old totals. Returns false when the
 *  document stopped being a draft before the batch ran. */
async function replaceItemsIfDraft(db: D1Database, documentId: string, items: DocItemInput[]): Promise<boolean> {
  const guard = `EXISTS (SELECT 1 FROM documents WHERE id = ? AND status = 'draft')`
  const stmts: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM document_items WHERE document_id = ? AND ${guard}`).bind(documentId, documentId),
  ]
  items.forEach((it, i) => {
    stmts.push(
      db.prepare(
        `INSERT INTO document_items (id, document_id, description, quantity, unit_price_cents, position)
         SELECT ?, ?, ?, ?, ?, ? WHERE ${guard}`,
      ).bind(uuid(), documentId, it.description, it.quantity, it.unit_price_cents, i, documentId),
    )
  })
  const res = await db.batch(stmts)
  return Number(res[0]?.meta?.changes ?? 0) >= 0 && items.every((_, i) => Number(res[i + 1]?.meta?.changes ?? 0) === 1 || items.length === 0)
}

async function loadOwned(c: any, id: string): Promise<any | null> {
  const doc = await getDocumentRow(c.env.DB, id)
  if (!doc) return null
  const me = c.get('userId')
  if (doc.pro_id !== me && doc.customer_user_id !== me) return null
  return doc
}

/** Public links live 90 days from issue/rotation (Dec 16). */
function publicTokenExpiry(): string {
  return new Date(Date.now() + 90 * 86400_000).toISOString()
}

async function loadByToken(c: any, token: string): Promise<any | null> {
  if (!token || token.length < 32) return null
  const hash = await sha256Hex(token)
  const doc = await c.env.DB
    .prepare('SELECT * FROM documents WHERE public_token_hash = ? AND public_token_expires_at > ?')
    .bind(hash, new Date().toISOString())
    .first()
  if (!doc || doc.status === 'cancelled' || doc.status === 'draft') return null
  return doc
}

function publicUrl(c: any, token: string): string {
  const origin = new URL(c.req.url).origin
  return `${origin}/invoice?token=${token}`
}

async function emailOutsideCustomer(c: any, doc: any, token: string): Promise<void> {
  if (!doc.customer_email) return
  const shaped = await shapeDocument(c.env.DB, doc)
  const link = publicUrl(c, token)
  const isInvoice = doc.kind === 'invoice'
  const heading = isInvoice ? `Invoice ${shaped.label} from ${shaped.pro_name}` : `Estimate ${shaped.label} from ${shaped.pro_name}`
  const body = isInvoice
    ? `${shaped.pro_name} sent you an invoice for ${money(doc.total_cents)}${doc.due_date ? `, due ${fmtDate(doc.due_date)}` : ''}. Tap below to view it, download the PDF, and mark it paid once you've paid the contractor directly.`
    : `${shaped.pro_name} sent you an estimate for ${money(doc.total_cents)}. Tap below to view it and accept or decline.`
  const html = brandShell(
    `<h2 style="margin:0 0 8px">${escapeHtml(heading)}</h2><p style="margin:0 0 16px">${escapeHtml(body)}</p>` +
    `<p style="margin:0 0 16px"><a href="${link}" style="background:#F7001B;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:700">View ${isInvoice ? 'invoice' : 'estimate'}</a></p>` +
    `<p style="margin:0;color:#5B6575;font-size:13px">Payment is made directly to the contractor. WorkinPros does not process or verify payments.</p>`,
  )
  await sendEmailBestEffort(c.env, {
    to: doc.customer_email,
    subject: heading,
    html,
    text: `${heading}\n\n${body}\n\nView it here: ${link}\n\nPayment is made directly to the contractor. WorkinPros does not process or verify payments.`,
  })
}

async function touchAndRefetch(c: any, id: string): Promise<any> {
  await c.env.DB
    .prepare("UPDATE documents SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
    .bind(id)
    .run()
  const doc = await getDocumentRow(c.env.DB, id)
  return c.json({ document: await shapeDocument(c.env.DB, doc) })
}

// p362: an in-app customer must be someone this pro really works with —
// the same sources the customer picker offers (their bookings and
// conversations), plus a project they quoted. An arbitrary user id could
// otherwise be sent invoices and notifications by a stranger. Outside
// customers (name/email/phone, no user id) are untouched.
async function proHasCustomerRelationship(db: D1Database, proId: string, customerId: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 AS x WHERE
       EXISTS (SELECT 1 FROM conversations
               WHERE (participant_a = ? AND participant_b = ?)
                  OR (participant_a = ? AND participant_b = ?))
       OR EXISTS (SELECT 1 FROM bookings WHERE pro_id = ? AND homeowner_id = ?)
       OR EXISTS (SELECT 1 FROM quotes q JOIN projects pr ON pr.id = q.project_id
                  WHERE q.pro_id = ? AND pr.owner_id = ?)`,
  ).bind(proId, customerId, customerId, proId, proId, customerId, proId, customerId)
    .first<{ x: number }>()
  return !!row
}

/** p362: every record a document links to must belong to this pro's work
 * and agree with the others. Returns an error message, or the customer
 * the booking proves when none was named. */
async function validateDocumentLinks(
  db: D1Database, proId: string,
  links: { customerUserId: string | null; bookingId: string | null; projectId: string | null; conversation: any },
): Promise<{ error: string } | { customerUserId: string | null }> {
  let { customerUserId } = links
  const { bookingId, projectId, conversation } = links
  let booking: any = null
  if (bookingId) {
    booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first<any>()
    if (!booking || booking.pro_id !== proId) return { error: 'Booking not found' }
    if (customerUserId && customerUserId !== booking.homeowner_id) return { error: 'Booking not found' }
    customerUserId = customerUserId ?? booking.homeowner_id
    if (projectId && booking.project_id && booking.project_id !== projectId && !conversation) {
      return { error: 'Project not found' }
    }
  }
  if (projectId) {
    const project = await db.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<any>()
    if (!project) return { error: 'Project not found' }
    const tiedByBooking = booking?.project_id === projectId
    const tiedByConversation = conversation?.project_id === projectId
    const quoted = tiedByBooking || tiedByConversation ? null : await db.prepare(
      'SELECT 1 AS x FROM quotes WHERE project_id = ? AND pro_id = ?',
    ).bind(projectId, proId).first<any>()
    if (!tiedByBooking && !tiedByConversation && !quoted) return { error: 'Project not found' }
    if (
      customerUserId && project.owner_id !== customerUserId
      && !tiedByBooking && !tiedByConversation
    ) return { error: 'Project not found' }
  }
  if (customerUserId && !conversation && !booking) {
    if (!(await proHasCustomerRelationship(db, proId, customerUserId))) {
      return { error: 'Customer not found' }
    }
  }
  return { customerUserId }
}

// ---------- create / edit drafts ----------

documentsRouter.post('/documents', requireRole('pro'), requireActiveSubscription, rateLimit({ max: 60, windowMs: 60_000, key: 'doc-create' }), async (c) => {
  const b = await c.req.json().catch(() => null) as any
  if (!b || (b.kind !== 'invoice' && b.kind !== 'estimate')) {
    return c.json({ error: 'kind must be invoice or estimate' }, 400)
  }
  const proId = c.get('userId')

  // Idempotent create (client_id), same convention as messages/proposals.
  if (b.client_id) {
    const existing = await c.env.DB
      .prepare('SELECT * FROM documents WHERE pro_id = ? AND client_id = ?')
      .bind(proId, String(b.client_id))
      .first<any>()
    if (existing) return c.json({ document: await shapeDocument(c.env.DB, existing) })
  }

  const items = b.items === undefined ? [] : cleanItems(b.items)
  if (items === null) return c.json({ error: 'Each item needs a description, a quantity above 0, and a price.' }, 400)

  // If a conversation is attached, the customer is the other participant.
  let customerUserId: string | null = b.customer_user_id ? String(b.customer_user_id) : null
  let conversationId: string | null = b.conversation_id ? String(b.conversation_id) : null
  let bookingId: string | null = b.booking_id ? String(b.booking_id) : null
  let projectId: string | null = b.project_id ? String(b.project_id) : null
  let conversation: any = null
  if (conversationId) {
    conversation = await c.env.DB
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .bind(conversationId)
      .first<any>()
    if (!conversation || (conversation.participant_a !== proId && conversation.participant_b !== proId)) {
      return c.json({ error: 'Conversation not found' }, 404)
    }
    customerUserId = conversation.participant_a === proId ? conversation.participant_b : conversation.participant_a
    bookingId = bookingId ?? conversation.booking_id ?? null
    projectId = projectId ?? conversation.project_id ?? null
  }
  const links = await validateDocumentLinks(c.env.DB, proId, {
    customerUserId, bookingId, projectId, conversation,
  })
  if ('error' in links) return c.json({ error: links.error }, 404)
  customerUserId = links.customerUserId
  // p454 (audit 154): a brand-new invoice/estimate aimed at an in-app
  // customer is new contact -- a block either way closes the door.
  if (customerUserId && await isBlockedEitherDirection(c.env.DB, proId, customerUserId)) {
    return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
  }

  let taxRateBp = Math.min(10000, Math.max(0, Math.round(Number(b.tax_rate_bp) || 0)))
  if (b.tax_rate_bp === undefined) {
    const prof = await c.env.DB.prepare('SELECT last_tax_rate_bp FROM pro_profiles WHERE user_id = ?').bind(proId).first<any>().catch(() => null)
    taxRateBp = Math.min(10000, Math.max(0, Math.round(Number(prof?.last_tax_rate_bp) || 0)))
  }
  const discountType = b.discount_type === 'amount' || b.discount_type === 'percent' ? b.discount_type : null
  const discountValue = Math.max(0, Math.round(Number(b.discount_value) || 0))
  const totals = computeTotals(items, taxRateBp, discountType, discountValue)

  const id = uuid()
  await c.env.DB
    .prepare(
      `INSERT INTO documents (id, kind, pro_id, customer_user_id, customer_name, customer_email, customer_phone,
        conversation_id, booking_id, project_id, title, notes, due_days, due_date, tax_rate_bp,
        discount_type, discount_value, subtotal_cents, discount_cents, tax_cents, total_cents, client_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, b.kind, proId, customerUserId,
      b.customer_name ? String(b.customer_name).slice(0, 120) : null,
      b.customer_email ? String(b.customer_email).slice(0, 160) : null,
      b.customer_phone ? String(b.customer_phone).slice(0, 40) : null,
      conversationId, bookingId, projectId,
      b.title ? String(b.title).slice(0, 200) : null,
      b.notes ? String(b.notes).slice(0, 1000) : null,
      [0, 7, 15, 30].includes(Number(b.due_days)) ? Number(b.due_days) : 7,
      b.due_date ? String(b.due_date).slice(0, 10) : null,
      taxRateBp, discountType, discountValue,
      totals.subtotal_cents, totals.discount_cents, totals.tax_cents, totals.total_cents,
      b.client_id ? String(b.client_id) : null,
    )
    .run()
  await replaceItems(c.env.DB, id, items)
  const doc = await getDocumentRow(c.env.DB, id)
  return c.json({ document: await shapeDocument(c.env.DB, doc) }, 201)
})

documentsRouter.patch('/documents/:id', requireRole('pro'), async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.status !== 'draft') return c.json({ error: 'Only drafts can be edited. Cancel and reissue to change a sent document.' }, 409)

  const b = await c.req.json().catch(() => null) as any
  if (!b) return c.json({ error: 'Invalid body' }, 400)

  let items: DocItemInput[] | undefined
  if (b.items !== undefined) {
    const cleaned = cleanItems(b.items)
    if (cleaned === null) return c.json({ error: 'Each item needs a description, a quantity above 0, and a price.' }, 400)
    items = cleaned
  }
  const currentItems = items ?? (await getDocumentItems(c.env.DB, doc.id))
    .map((it: any) => ({ description: it.description, quantity: it.quantity, unit_price_cents: it.unit_price_cents }))

  // p362: retargeting a draft at a different in-app customer follows the
  // create rule. The customer already on the draft always re-saves as-is
  // (autosave, older drafts), and clearing to an outside customer works.
  const nextCustomerUserId = b.customer_user_id !== undefined
    ? (b.customer_user_id ? String(b.customer_user_id) : null)
    : doc.customer_user_id
  if (nextCustomerUserId && nextCustomerUserId !== doc.customer_user_id) {
    let allowed = false
    if (doc.booking_id) {
      const bk = await c.env.DB.prepare('SELECT * FROM bookings WHERE id = ?').bind(doc.booking_id).first<any>()
      allowed = !!bk && bk.pro_id === c.get('userId') && bk.homeowner_id === nextCustomerUserId
    } else if (doc.conversation_id) {
      const conv = await c.env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(doc.conversation_id).first<any>()
      allowed = !!conv && (
        (conv.participant_a === c.get('userId') && conv.participant_b === nextCustomerUserId)
        || (conv.participant_b === c.get('userId') && conv.participant_a === nextCustomerUserId)
      )
    } else {
      allowed = await proHasCustomerRelationship(c.env.DB, c.get('userId'), nextCustomerUserId)
    }
    if (!allowed) return c.json({ error: 'Customer not found' }, 404)
  }

  const taxRateBp = b.tax_rate_bp !== undefined ? Math.min(10000, Math.max(0, Math.round(Number(b.tax_rate_bp) || 0))) : doc.tax_rate_bp
  const discountType = b.discount_type !== undefined ? (b.discount_type === 'amount' || b.discount_type === 'percent' ? b.discount_type : null) : doc.discount_type
  const discountValue = b.discount_value !== undefined ? Math.max(0, Math.round(Number(b.discount_value) || 0)) : doc.discount_value
  const totals = computeTotals(currentItems, taxRateBp, discountType, discountValue)

  const edited = await c.env.DB
    .prepare(
      `UPDATE documents SET
        customer_user_id = ?, customer_name = ?, customer_email = ?, customer_phone = ?,
        title = ?, notes = ?, due_days = ?, due_date = ?,
        tax_rate_bp = ?, discount_type = ?, discount_value = ?,
        subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND status = 'draft'`,
    )
    .bind(
      nextCustomerUserId,
      b.customer_name !== undefined ? (b.customer_name ? String(b.customer_name).slice(0, 120) : null) : doc.customer_name,
      b.customer_email !== undefined ? (b.customer_email ? String(b.customer_email).slice(0, 160) : null) : doc.customer_email,
      b.customer_phone !== undefined ? (b.customer_phone ? String(b.customer_phone).slice(0, 40) : null) : doc.customer_phone,
      b.title !== undefined ? (b.title ? String(b.title).slice(0, 200) : null) : doc.title,
      b.notes !== undefined ? (b.notes ? String(b.notes).slice(0, 1000) : null) : doc.notes,
      b.due_days !== undefined ? ([0, 7, 15, 30].includes(Number(b.due_days)) ? Number(b.due_days) : doc.due_days) : doc.due_days,
      b.due_date !== undefined ? (b.due_date ? String(b.due_date).slice(0, 10) : null) : doc.due_date,
      taxRateBp, discountType, discountValue,
      totals.subtotal_cents, totals.discount_cents, totals.tax_cents, totals.total_cents,
      doc.id,
    )
    .run()
  if ((edited.meta?.changes ?? 0) !== 1) return c.json({ error: 'Only drafts can be edited.' }, 409)
  if (items) {
    const replaced = await replaceItemsIfDraft(c.env.DB, doc.id, items)
    if (!replaced) return c.json({ error: 'Only drafts can be edited.' }, 409)
  }
  const fresh = await getDocumentRow(c.env.DB, doc.id)
  return c.json({ document: await shapeDocument(c.env.DB, fresh) })
})

documentsRouter.delete('/documents/:id', requireRole('pro'), async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.status !== 'draft') return c.json({ error: 'Only drafts can be deleted. Cancel a sent document instead.' }, 409)
  // p449 (audit C14/123): ONE batch, every statement guarded on the row
  // still being THIS draft -- a send landing between the read and the
  // delete can no longer be destroyed.
  // Conversion links are self-FKs (migration 0079): clear both
  // directions first or the DELETE violates the FK and 500s.
  const guard = `EXISTS (SELECT 1 FROM documents WHERE id = ? AND status = 'draft' AND pro_id = ?)`
  const del = await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM document_items WHERE document_id = ? AND ${guard}`).bind(doc.id, doc.id, doc.pro_id),
    c.env.DB.prepare(`UPDATE documents SET converted_to_id = NULL WHERE converted_to_id = ? AND ${guard}`).bind(doc.id, doc.id, doc.pro_id),
    c.env.DB.prepare(`UPDATE documents SET converted_from_id = NULL WHERE converted_from_id = ? AND ${guard}`).bind(doc.id, doc.id, doc.pro_id),
    c.env.DB.prepare(`DELETE FROM documents WHERE id = ? AND status = 'draft' AND pro_id = ?`).bind(doc.id, doc.pro_id),
  ])
  if (Number(del[3]?.meta?.changes ?? 0) !== 1) {
    return c.json({ error: 'Only drafts can be deleted. Cancel a sent document instead.' }, 409)
  }
  return c.json({ ok: true })
})

// ---------- reads ----------

documentsRouter.get('/documents', async (c) => {
  const me = c.get('userId')
  const role = c.get('role')
  const kind = c.req.query('kind')
  const status = c.req.query('status')
  const q = (c.req.query('q') || '').trim().toLowerCase()
  // p449 (audit C34/145 + list item 16): kind, status, and search run
  // in SQL, the page is bounded by limit/offset, and `total` is a real
  // COUNT over the same filters -- the old shape cut to the newest 200
  // first, so older unpaid invoices vanished from search and overdue.
  let sql = 'SELECT * FROM documents WHERE '
  let countSql = 'SELECT COUNT(*) AS n FROM documents WHERE '
  const binds: any[] = []
  if (role === 'pro') { sql += 'pro_id = ?'; countSql += 'pro_id = ?'; binds.push(me) }
  else { sql += 'customer_user_id = ? AND status != ?'; countSql += 'customer_user_id = ? AND status != ?'; binds.push(me, 'draft') }
  if (kind === 'invoice' || kind === 'estimate') { sql += ' AND kind = ?'; countSql += ' AND kind = ?'; binds.push(kind) }
  if (status === 'overdue') {
    const clause = " AND kind = 'invoice' AND status = 'sent' AND due_date IS NOT NULL AND due_date < ?"
    sql += clause; countSql += clause; binds.push(todayCivil())
  } else if (status) {
    sql += ' AND status = ?'; countSql += ' AND status = ?'; binds.push(status)
  }
  if (q) {
    const clause = " AND (LOWER(COALESCE(customer_name, '')) LIKE ? OR LOWER(COALESCE(title, '')) LIKE ? OR CAST(number AS TEXT) LIKE ?)"
    sql += clause; countSql += clause
    const like = '%' + q + '%'
    binds.push(like, like, like)
  }
  const limitRaw = parseInt(c.req.query('limit') || '', 10)
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, limitRaw) : 100
  const offsetRaw = parseInt(c.req.query('offset') || '', 10)
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0
  sql += ' ORDER BY updated_at DESC LIMIT ? OFFSET ?'
  const [res, countRow] = await Promise.all([
    c.env.DB.prepare(sql).bind(...binds, limit, offset).all<any>(),
    c.env.DB.prepare(countSql).bind(...binds).first<{ n: number }>(),
  ])
  const docs = res.results ?? []
  const shaped = []
  for (const d of docs) shaped.push(await shapeDocument(c.env.DB, d, { withItems: false }))
  return c.json({ documents: shaped, total: Number(countRow?.n ?? docs.length), limit, offset })
})

documentsRouter.get('/documents/customers', requireRole('pro'), async (c) => {
  const proId = c.get('userId')
  const res = await c.env.DB
    .prepare(
      `SELECT u.id AS user_id, u.full_name AS name,
              (SELECT p.title FROM projects p WHERE p.id = b.project_id) AS last_job
       FROM bookings b JOIN users u ON u.id = b.homeowner_id
       WHERE b.pro_id = ?
       GROUP BY u.id ORDER BY MAX(b.created_at) DESC LIMIT 50`,
    )
    .bind(proId)
    .all<any>()
    .catch(() => ({ results: [] as any[] }))
  const seen = new Set((res.results ?? []).map((r: any) => r.user_id))
  const convRes = await c.env.DB
    .prepare(
      `SELECT CASE WHEN participant_a = ? THEN participant_b ELSE participant_a END AS other_id
       FROM conversations WHERE participant_a = ? OR participant_b = ?`,
    )
    .bind(proId, proId, proId)
    .all<any>()
    .catch(() => ({ results: [] as any[] }))
  const customers = (res.results ?? []).map((r: any) => ({ user_id: r.user_id, name: r.name, last_job: r.last_job || null }))
  for (const row of convRes.results ?? []) {
    if (seen.has(row.other_id)) continue
    seen.add(row.other_id)
    const u = await c.env.DB.prepare('SELECT full_name FROM users WHERE id = ?').bind(row.other_id).first<any>().catch(() => null)
    if (u?.full_name) customers.push({ user_id: row.other_id, name: u.full_name, last_job: null })
  }
  return c.json({ customers })
})

documentsRouter.get('/documents/item-suggestions', requireRole('pro'), async (c) => {
  const res = await c.env.DB
    .prepare(
      `SELECT i.description, i.unit_price_cents, MAX(d.updated_at) AS last_used
       FROM document_items i JOIN documents d ON d.id = i.document_id
       WHERE d.pro_id = ? GROUP BY i.description, i.unit_price_cents
       ORDER BY last_used DESC LIMIT 30`,
    )
    .bind(c.get('userId'))
    .all<any>()
    .catch(() => ({ results: [] as any[] }))
  return c.json({ suggestions: res.results ?? [] })
})

documentsRouter.get('/documents/:id', async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  // A customer never sees a draft.
  if (doc.customer_user_id === c.get('userId') && doc.pro_id !== c.get('userId') && doc.status === 'draft') {
    return c.json({ error: 'Document not found' }, 404)
  }
  return c.json({ document: await shapeDocument(c.env.DB, doc) })
})

documentsRouter.get('/conversations/:id/documents', async (c) => {
  const me = c.get('userId')
  const conv = await c.env.DB.prepare('SELECT * FROM conversations WHERE id = ?').bind(c.req.param('id')).first<any>()
  if (!conv || (conv.participant_a !== me && conv.participant_b !== me)) {
    return c.json({ error: 'Conversation not found' }, 404)
  }
  const res = await c.env.DB
    .prepare('SELECT * FROM documents WHERE conversation_id = ? ORDER BY created_at')
    .bind(conv.id)
    .all<any>()
  const shaped = []
  for (const d of res.results ?? []) {
    if (d.status === 'draft' && d.pro_id !== me) continue
    shaped.push(await shapeDocument(c.env.DB, d))
  }
  return c.json({ documents: shaped })
})

// ---------- status transitions ----------

documentsRouter.post('/documents/:id/send', requireRole('pro'), requireActiveSubscription, rateLimit({ max: 20, windowMs: 60_000, key: 'doc-send' }), async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.status !== 'draft') return c.json({ error: 'This document was already sent.' }, 409)
  // p454 (audit 154): sending to an in-app customer is new contact.
  if (doc.customer_user_id && await isBlockedEitherDirection(c.env.DB, doc.pro_id, doc.customer_user_id)) {
    return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
  }

  const items = await getDocumentItems(c.env.DB, doc.id)
  if (!items.length) return c.json({ error: 'Add at least one charge before sending.' }, 400)
  if (!(doc.total_cents > 0)) return c.json({ error: 'The total must be above $0 to send.' }, 400)
  if (!doc.customer_user_id && !doc.customer_email && !doc.customer_phone) {
    return c.json({ error: 'Add a customer (or an outside email/phone) before sending.' }, 400)
  }

  // #69: one Pro can send branded documents to at most 50 DIFFERENT outside
  // email addresses per day (the 20/min send limiter above still applies).
  const outsideEmail = !doc.customer_user_id && doc.customer_email
    ? String(doc.customer_email).trim().toLowerCase() : null
  if (outsideEmail && !(await docSendRecipientAllowed(c.env.DB, doc.pro_id, outsideEmail, todayUtc()))) {
    return c.json({
      error: "You've reached today's limit of 50 different outside email addresses for document sends. You can send to new customers again tomorrow.",
      code: 'doc_send_daily_cap',
    }, 429)
  }

  const number = await assignNumber(c.env.DB, doc.pro_id, doc.kind)
  const sentDate = todayUtc()
  const dueDate = doc.kind === 'invoice' ? (doc.due_date || addDays(sentDate, doc.due_days ?? 7)) : doc.due_date

  // Outside customers get a secure token link at send time.
  let token: string | null = null
  let tokenHash: string | null = null
  if (!doc.customer_user_id) {
    token = newPublicToken()
    tokenHash = await sha256Hex(token)
  }

  const sentClaim = await c.env.DB
    .prepare(
      `UPDATE documents SET number = ?, status = 'sent', due_date = ?, sent_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
         public_token_hash = ?, public_token_expires_at = ?, public_token_plain = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND status = 'draft'`,
    )
    .bind(number, dueDate, tokenHash, tokenHash ? publicTokenExpiry() : null, token, doc.id)
    .run()
  if ((sentClaim.meta?.changes ?? 0) !== 1) return c.json({ error: 'This document was already sent.' }, 409)

  // #69: the send went out — remember this outside address for today's cap.
  if (outsideEmail) await recordDocSendRecipient(c.env.DB, doc.pro_id, outsideEmail, todayUtc()).catch(() => {})

  // Remember the tax rate for next time.
  await c.env.DB
    .prepare('UPDATE pro_profiles SET last_tax_rate_bp = ? WHERE user_id = ?')
    .bind(doc.tax_rate_bp, doc.pro_id)
    .run()
    .catch(() => {})

  const fresh = await getDocumentRow(c.env.DB, doc.id)
  if (doc.customer_user_id) {
    notifyInBackground(c, createNotification(c.env, doc.customer_user_id,
      doc.kind === 'invoice' ? 'invoice_received' : 'estimate_received',
      { document_id: doc.id, conversation_id: doc.conversation_id || undefined, amount_cents: doc.total_cents, label: docLabel(fresh) }))
  } else if (token) {
    notifyInBackground(c, emailOutsideCustomer(c, fresh, token))
  }
  const shaped = await shapeDocument(c.env.DB, fresh)
  // p449 (audit C15/124): phone-only outside customers get NO delivery
  // from us -- say so on the response instead of implying it sent.
  const delivery = doc.customer_user_id
    ? 'in_app'
    : doc.customer_email
      ? 'email'
      : token
        ? 'link_only_copy_it_yourself'
        : null
  return c.json({ document: shaped, share_url: token ? publicUrl(c, token) : null, delivery })
})

documentsRouter.post('/documents/:id/share-link', async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.status === 'draft' || doc.status === 'cancelled') {
    return c.json({ error: 'Send the document before sharing a link.' }, 409)
  }
  // p449 (audit C15/124): Share returns the EXISTING live link -- the
  // stable-link rule. Rotation happens only when there is no live link
  // to return (never issued, expired, or a pre-p449 row whose raw token
  // was never stored); the response says when that one-time rotation
  // happened so the client can warn.
  const livePlain = (doc as any).public_token_plain as string | null
  const liveUntil = (doc as any).public_token_expires_at as string | null
  if (livePlain && liveUntil && liveUntil > new Date().toISOString()) {
    return c.json({ share_url: publicUrl(c, livePlain), rotated: false })
  }
  const token = newPublicToken()
  await c.env.DB
    .prepare("UPDATE documents SET public_token_hash = ?, public_token_expires_at = ?, public_token_plain = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status NOT IN ('draft','cancelled')")
    .bind(await sha256Hex(token), publicTokenExpiry(), token, doc.id)
    .run()
  return c.json({ share_url: publicUrl(c, token), rotated: true })
})

documentsRouter.post('/documents/:id/report-paid', async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.customer_user_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  return reportPaid(c, doc)
})

async function reportPaid(c: any, doc: any): Promise<Response> {
  if (doc.kind !== 'invoice') return c.json({ error: 'Only invoices can be marked paid.' }, 400)
  if (doc.status === 'paid') return c.json({ error: 'This invoice is already paid.' }, 409)
  if (doc.status !== 'sent') return c.json({ error: 'This invoice is not awaiting payment.' }, 409)
  const claim = await c.env.DB
    .prepare(
      `UPDATE documents SET status = 'payment_reported', payment_reported_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status = 'sent'`,
    )
    .bind(doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'This invoice is not awaiting payment.' }, 409)
  notifyInBackground(c, createNotification(c.env, doc.pro_id, 'invoice_payment_reported',
    { document_id: doc.id, conversation_id: doc.conversation_id || undefined, amount_cents: doc.total_cents, label: docLabel(doc) }))
  return touchAndRefetch(c, doc.id)
}

documentsRouter.post('/documents/:id/confirm-payment', requireRole('pro'), async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.status !== 'payment_reported') return c.json({ error: 'No reported payment to confirm.' }, 409)
  const claim = await c.env.DB
    .prepare(
      `UPDATE documents SET status = 'paid', paid_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), paid_via = 'customer_report',
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status = 'payment_reported'`,
    )
    .bind(doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'No reported payment to confirm.' }, 409)
  if (doc.customer_user_id) {
    notifyInBackground(c, createNotification(c.env, doc.customer_user_id, 'invoice_paid',
      { document_id: doc.id, conversation_id: doc.conversation_id || undefined, label: docLabel(doc) }))
  }
  return touchAndRefetch(c, doc.id)
})

documentsRouter.post('/documents/:id/mark-paid', requireRole('pro'), async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.kind !== 'invoice' || (doc.status !== 'sent' && doc.status !== 'payment_reported')) {
    return c.json({ error: 'Only a sent invoice can be marked paid.' }, 409)
  }
  const claim = await c.env.DB
    .prepare(
      `UPDATE documents SET status = 'paid', paid_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), paid_via = 'pro_marked',
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status IN ('sent','payment_reported')`,
    )
    .bind(doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'Only a sent invoice can be marked paid.' }, 409)
  if (doc.customer_user_id) {
    notifyInBackground(c, createNotification(c.env, doc.customer_user_id, 'invoice_paid',
      { document_id: doc.id, conversation_id: doc.conversation_id || undefined, label: docLabel(doc) }))
  }
  return touchAndRefetch(c, doc.id)
})

documentsRouter.post('/documents/:id/cancel', requireRole('pro'), async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.status === 'paid' || doc.status === 'converted' || doc.status === 'cancelled') {
    return c.json({ error: 'This document can no longer be cancelled.' }, 409)
  }
  const wasSent = doc.status !== 'draft'
  const claim = await c.env.DB
    .prepare(
      `UPDATE documents SET status = 'cancelled', public_token_hash = NULL, public_token_expires_at = NULL,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND status NOT IN ('paid','converted','cancelled')`,
    )
    .bind(doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'This document can no longer be cancelled.' }, 409)
  if (wasSent && doc.customer_user_id) {
    notifyInBackground(c, createNotification(c.env, doc.customer_user_id, 'invoice_cancelled',
      { document_id: doc.id, conversation_id: doc.conversation_id || undefined, label: docLabel(doc) }))
  } else if (wasSent && doc.customer_email) {
    // p449 (audit C34/147): an outside customer whose document is
    // cancelled -- including one they already reported paying -- is
    // told by email; before, only in-app customers ever heard.
    notifyInBackground(c, (async () => {
      const heading = `${docLabel(doc)} was cancelled`
      await sendEmailBestEffort(c.env, {
        to: doc.customer_email,
        subject: heading,
        text: `${heading}\n\nThe ${doc.kind} ${docLabel(doc)} was cancelled by the pro. If you already paid it, contact the pro directly -- WorkinPros does not process or verify payments.`,
        html: brandShell(`<h2 style="margin:0 0 8px">${escapeHtml(heading)}</h2><p style="margin:0">The ${escapeHtml(doc.kind)} ${escapeHtml(docLabel(doc))} was cancelled by the pro. If you already paid it, contact the pro directly -- WorkinPros does not process or verify payments.</p>`),
      })
    })())
  }
  return touchAndRefetch(c, doc.id)
})

documentsRouter.post('/documents/:id/remind', requireRole('pro'), rateLimit({ max: 10, windowMs: 60_000, key: 'doc-remind' }), async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.kind !== 'invoice' || doc.status !== 'sent') {
    return c.json({ error: 'Reminders can only be sent on an unpaid invoice.' }, 409)
  }
  // p454 (audit 154): a reminder is new contact too.
  if (doc.customer_user_id && await isBlockedEitherDirection(c.env.DB, doc.pro_id, doc.customer_user_id)) {
    return c.json({ error: 'You cannot contact this person.', code: 'blocked' }, 403)
  }
  const last = doc.last_reminded_at
  if (last && Date.now() - Date.parse(last) < 20 * 60 * 60 * 1000) {
    return c.json({ error: 'A reminder was already sent recently. Try again tomorrow.' }, 429)
  }
  const claim = await c.env.DB
    .prepare(`UPDATE documents SET last_reminded_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND kind = 'invoice' AND status = 'sent'
         AND (last_reminded_at IS NULL OR last_reminded_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-20 hours'))`)
    .bind(doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'A reminder was already sent recently. Try again tomorrow.' }, 429)
  if (doc.customer_user_id) {
    notifyInBackground(c, createNotification(c.env, doc.customer_user_id, 'invoice_reminder',
      { document_id: doc.id, conversation_id: doc.conversation_id || undefined, amount_cents: doc.total_cents, label: docLabel(doc) }))
  } else if (doc.customer_email && (doc as any).public_token_plain) {
    // p449 (audit C15/124): re-email the EXISTING link. The old code
    // rotated the token first -- for a phone-only customer (no email)
    // that killed their only link while telling the pro it worked.
    // No email on file: nothing is rotated and nothing is sent; the
    // response below says the reminder did not go out.
    const fresh = await getDocumentRow(c.env.DB, doc.id)
    notifyInBackground(c, emailOutsideCustomer(c, fresh, (doc as any).public_token_plain))
    return touchAndRefetch(c, doc.id)
  } else if (!doc.customer_user_id) {
    const fresh = await getDocumentRow(c.env.DB, doc.id)
    return c.json({
      document: await shapeDocument(c.env.DB, fresh),
      reminder_sent: false,
      message: 'No email on file for this customer, so no reminder was sent. Share the invoice link with them yourself.',
    })
  }
  return touchAndRefetch(c, doc.id)
})

documentsRouter.post('/documents/:id/respond', async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.customer_user_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  const b = await c.req.json().catch(() => null) as any
  const accept = b?.accept === true
  return respondEstimate(c, doc, accept)
})

async function respondEstimate(c: any, doc: any, accept: boolean): Promise<Response> {
  if (doc.kind !== 'estimate') return c.json({ error: 'Only estimates can be accepted or declined.' }, 400)
  if (doc.status !== 'sent') return c.json({ error: 'This estimate is no longer open.' }, 409)
  const claim = await c.env.DB
    .prepare(
      `UPDATE documents SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status = 'sent'`,
    )
    .bind(accept ? 'accepted' : 'declined', doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'This estimate is no longer open.' }, 409)
  notifyInBackground(c, createNotification(c.env, doc.pro_id,
    accept ? 'estimate_accepted' : 'estimate_declined',
    { document_id: doc.id, conversation_id: doc.conversation_id || undefined, label: docLabel(doc) }))
  return touchAndRefetch(c, doc.id)
}

documentsRouter.post('/documents/:id/convert', requireRole('pro'), requireActiveSubscription, async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.pro_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  if (doc.kind !== 'estimate' || doc.status !== 'accepted') {
    return c.json({ error: 'Only an accepted estimate can become an invoice.' }, 409)
  }
  if (doc.converted_to_id) return c.json({ error: 'This estimate was already converted.' }, 409)

  const items = await getDocumentItems(c.env.DB, doc.id)
  const id = uuid()
  await c.env.DB
    .prepare(
      `INSERT INTO documents (id, kind, pro_id, customer_user_id, customer_name, customer_email, customer_phone,
        conversation_id, booking_id, project_id, title, notes, due_days, tax_rate_bp, discount_type, discount_value,
        subtotal_cents, discount_cents, tax_cents, total_cents, converted_from_id)
       VALUES (?, 'invoice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, doc.pro_id, doc.customer_user_id, doc.customer_name, doc.customer_email, doc.customer_phone,
      doc.conversation_id, doc.booking_id, doc.project_id, doc.title, doc.notes, doc.due_days ?? 7,
      doc.tax_rate_bp, doc.discount_type, doc.discount_value,
      doc.subtotal_cents, doc.discount_cents, doc.tax_cents, doc.total_cents, doc.id)
    .run()
  await replaceItems(c.env.DB, id, items.map((it: any) => ({
    description: it.description, quantity: it.quantity, unit_price_cents: it.unit_price_cents,
  })))
  const claim = await c.env.DB
    .prepare(
      `UPDATE documents SET status = 'converted', converted_to_id = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND status = 'accepted' AND converted_to_id IS NULL`,
    )
    .bind(id, doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) {
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM document_items WHERE document_id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(id),
    ])
    return c.json({ error: 'This estimate was already converted.' }, 409)
  }
  const fresh = await getDocumentRow(c.env.DB, id)
  return c.json({ document: await shapeDocument(c.env.DB, fresh) }, 201)
})

// ---------- PDF ----------

// p341: the app's PDF button asks for this five-minute signed view
// link (pro or customer) and opens it in the in-app browser. It
// replaces minting a public share link per tap, which rotated the
// customer's secure link, failed for homeowners (share-link is
// pro-only), and left the app for Safari's download flow. A GET on
// purpose: it writes nothing, so the app's mutation cache-clear
// never fires, and the app never caches the answer (cache.ts).
documentsRouter.get('/documents/:id/pdf-link', async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.status === 'draft' || doc.status === 'cancelled') {
    return c.json({ error: 'Send the document before opening its PDF.' }, 409)
  }
  const signed = await signDocumentPdfLink(c.env, doc.id, c.get('userId'))
  const origin = new URL(c.req.url).origin
  return c.json(
    { pdf_url: origin + '/api/public/document-pdf/' + signed.token, expires_at: signed.expiresAt },
    200,
    { 'Cache-Control': 'private, no-store' },
  )
})

documentsRouter.get('/documents/:id/pdf', async (c) => {
  const doc = await loadOwned(c, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found' }, 404)
  if (doc.customer_user_id === c.get('userId') && doc.pro_id !== c.get('userId') && doc.status === 'draft') {
    return c.json({ error: 'Document not found' }, 404)
  }
  const bytes = await generateDocumentPdf(c.env, doc)
  return new Response(bytes as any, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${docLabel(doc)}.pdf"`,
    },
  })
})

// ---------- public token endpoints (outside customers) ----------

const publicRate = rateLimit({ max: 60, windowMs: 60_000, key: 'doc-public' })

documentsRouter.get('/public/documents/:token', publicRate, async (c) => {
  const doc = await loadByToken(c, c.req.param('token'))
  if (!doc) return c.json({ error: 'This link is no longer valid.' }, 404)
  const shaped = await shapeDocument(c.env.DB, doc)
  const links = await getProPaymentLinks(c.env.DB, doc.pro_id)
  return c.json({ document: shaped, payment_links: links })
})

documentsRouter.post('/public/documents/:token/report-paid', publicRate, async (c) => {
  const doc = await loadByToken(c, c.req.param('token'))
  if (!doc) return c.json({ error: 'This link is no longer valid.' }, 404)
  return reportPaidPublic(c, doc)
})

async function reportPaidPublic(c: any, doc: any): Promise<Response> {
  if (doc.kind !== 'invoice') return c.json({ error: 'Only invoices can be marked paid.' }, 400)
  if (doc.status === 'paid') return c.json({ error: 'This invoice is already paid.' }, 409)
  if (doc.status !== 'sent') return c.json({ error: 'This invoice is not awaiting payment.' }, 409)
  const claim = await c.env.DB
    .prepare(
      `UPDATE documents SET status = 'payment_reported', payment_reported_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status = 'sent'`,
    )
    .bind(doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'This invoice is not awaiting payment.' }, 409)
  notifyInBackground(c, createNotification(c.env, doc.pro_id, 'invoice_payment_reported',
    { document_id: doc.id, amount_cents: doc.total_cents, label: docLabel(doc) }))
  const fresh = await getDocumentRow(c.env.DB, doc.id)
  return c.json({ document: await shapeDocument(c.env.DB, fresh) })
}

documentsRouter.post('/public/documents/:token/respond', publicRate, async (c) => {
  const doc = await loadByToken(c, c.req.param('token'))
  if (!doc) return c.json({ error: 'This link is no longer valid.' }, 404)
  const b = await c.req.json().catch(() => null) as any
  const accept = b?.accept === true
  if (doc.kind !== 'estimate') return c.json({ error: 'Only estimates can be accepted or declined.' }, 400)
  if (doc.status !== 'sent') return c.json({ error: 'This estimate is no longer open.' }, 409)
  const claim = await c.env.DB
    .prepare(`UPDATE documents SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND status = 'sent'`)
    .bind(accept ? 'accepted' : 'declined', doc.id)
    .run()
  if ((claim.meta?.changes ?? 0) !== 1) return c.json({ error: 'This estimate is no longer open.' }, 409)
  notifyInBackground(c, createNotification(c.env, doc.pro_id,
    accept ? 'estimate_accepted' : 'estimate_declined',
    { document_id: doc.id, label: docLabel(doc) }))
  const fresh = await getDocumentRow(c.env.DB, doc.id)
  return c.json({ document: await shapeDocument(c.env.DB, fresh) })
})

documentsRouter.get('/public/documents/:token/pdf', publicRate, async (c) => {
  const doc = await loadByToken(c, c.req.param('token'))
  if (!doc) return c.json({ error: 'This link is no longer valid.' }, 404)
  const bytes = await generateDocumentPdf(c.env, doc)
  return new Response(bytes as any, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${docLabel(doc)}.pdf"`,
    },
  })
})

// p341: the signed view link itself. Ownership and status are
// re-checked here, not trusted from the token, and the PDF is
// inline so the in-app browser renders it instead of running a
// download. The public share-link PDF above stays an attachment.
documentsRouter.get('/public/document-pdf/:token', publicRate, async (c) => {
  const claim = await readDocumentPdfLink(c.env, c.req.param('token'))
  if (!claim) return c.json({ error: 'This link is no longer valid.' }, 404)
  const doc = await getDocumentRow(c.env.DB, claim.documentId)
  if (!doc || (doc.pro_id !== claim.userId && doc.customer_user_id !== claim.userId)) {
    return c.json({ error: 'This link is no longer valid.' }, 404)
  }
  if (doc.status === 'draft' || doc.status === 'cancelled') {
    return c.json({ error: 'This link is no longer valid.' }, 404)
  }
  const bytes = await generateDocumentPdf(c.env, doc)
  return new Response(bytes as any, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="' + docLabel(doc) + '.pdf"',
      'Cache-Control': 'private, no-store',
    },
  })
})
