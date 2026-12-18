// Invoices & Estimates ("documents") — shared helpers: totals, numbering,
// display status, shaping, public tokens, and the PDF renderer.
// Money is integer cents everywhere; tax/discount percents are basis points.

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import type { Env } from '../types'
import { getObject } from './storage'

export interface DocItemInput {
  description: string
  quantity: number
  unit_price_cents: number
}

export interface Totals {
  subtotal_cents: number
  discount_cents: number
  tax_cents: number
  total_cents: number
}

export function computeTotals(
  items: DocItemInput[],
  taxRateBp: number,
  discountType: string | null,
  discountValue: number,
): Totals {
  const subtotal = items.reduce(
    (sum, it) => sum + Math.round((Number(it.quantity) || 0) * (Number(it.unit_price_cents) || 0)),
    0,
  )
  let discount = 0
  if (discountType === 'amount') discount = Math.min(Math.max(0, discountValue || 0), subtotal)
  else if (discountType === 'percent') discount = Math.round((subtotal * Math.min(10000, Math.max(0, discountValue || 0))) / 10000)
  const taxable = Math.max(0, subtotal - discount)
  const tax = Math.round((taxable * Math.min(10000, Math.max(0, taxRateBp || 0))) / 10000)
  return { subtotal_cents: subtotal, discount_cents: discount, tax_cents: tax, total_cents: taxable + tax }
}

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

/** p449 (audit C34/145): the civil 'today' for due/overdue math is the
 *  product timezone day (America/New_York), never the UTC day -- a US
 *  evening invoice used to be dated tomorrow and flip overdue the same
 *  evening. Per-pro timezones are not stored; New York is the same
 *  convention quote dates and job reminders already use. */
export function todayCivil(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date())
  const y = parts.find((x) => x.type === 'year')?.value ?? ''
  const m = parts.find((x) => x.type === 'month')?.value ?? ''
  const d = parts.find((x) => x.type === 'day')?.value ?? ''
  return y && m && d ? y + '-' + m + '-' + d : todayUtc()
}

export function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Overdue is derived, never stored: a sent invoice past its due date. */
export function displayStatus(doc: any, today: string = todayCivil()): string {
  if (doc.kind === 'invoice' && doc.status === 'sent' && doc.due_date && doc.due_date < today) {
    return 'overdue'
  }
  return doc.status
}

export function docLabel(doc: any): string {
  const prefix = doc.kind === 'invoice' ? 'INV' : 'EST'
  return doc.number ? `${prefix}-${doc.number}` : prefix
}

export async function getDocumentRow(db: D1Database, id: string): Promise<any | null> {
  return db.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<any>()
}

export async function getDocumentItems(db: D1Database, documentId: string): Promise<any[]> {
  const res = await db
    .prepare('SELECT * FROM document_items WHERE document_id = ? ORDER BY position')
    .bind(documentId)
    .all<any>()
  return res.results ?? []
}

export async function shapeDocument(
  db: D1Database,
  doc: any,
  opts: { withItems?: boolean } = {},
): Promise<any> {
  const items = opts.withItems === false ? undefined : await getDocumentItems(db, doc.id)
  const pro = await db
    .prepare(
      `SELECT u.full_name AS pro_name, u.phone AS pro_phone, u.email AS pro_email,
              p.business_name, p.logo_key, p.service_area_zip
       FROM users u LEFT JOIN pro_profiles p ON p.user_id = u.id WHERE u.id = ?`,
    )
    .bind(doc.pro_id)
    .first<any>()
    .catch(() => null)
  // p449 (audit C34/147): the pro's phone reaches a document or PDF
  // only under the SAME rule as their public profile (pros.ts
  // parseContact): the contact card's phone_public switch. Off means
  // no phone anywhere; on (or never set) means the contact phone, or
  // the account phone when the card carries none.
  let shownProPhone: string | null = pro?.pro_phone || null
  try {
    const pub = await db
      .prepare('SELECT contact FROM pro_profiles WHERE user_id = ?')
      .bind(doc.pro_id)
      .first<any>()
    const raw = pub?.contact
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const o = JSON.parse(raw)
        if (o && typeof o === 'object') {
          if ((o as any).phone_public === false) shownProPhone = null
          else if (String((o as any).phone ?? '').trim()) shownProPhone = String((o as any).phone).trim()
        }
      } catch { /* legacy free-text contact: profile rule keeps fallback */ }
    }
  } catch { /* keep the profile-rule fallback */ }

  let customerName = doc.customer_name || null
  if (!customerName && doc.customer_user_id) {
    const cust = await db
      .prepare('SELECT full_name FROM users WHERE id = ?')
      .bind(doc.customer_user_id)
      .first<any>()
      .catch(() => null)
    customerName = cust?.full_name ?? null
  }
  return {
    id: doc.id,
    kind: doc.kind,
    label: docLabel(doc),
    number: doc.number,
    status: doc.status,
    display_status: displayStatus(doc),
    pro_id: doc.pro_id,
    pro_name: pro?.business_name || pro?.pro_name || 'Your pro',
    business_name: pro?.business_name || null,
    pro_phone: shownProPhone,
    customer_user_id: doc.customer_user_id,
    customer_name: customerName,
    customer_email: doc.customer_email,
    customer_phone: doc.customer_phone,
    conversation_id: doc.conversation_id,
    booking_id: doc.booking_id,
    project_id: doc.project_id,
    title: doc.title,
    notes: doc.notes,
    due_days: doc.due_days,
    due_date: doc.due_date,
    tax_rate_bp: doc.tax_rate_bp,
    discount_type: doc.discount_type,
    discount_value: doc.discount_value,
    subtotal_cents: doc.subtotal_cents,
    discount_cents: doc.discount_cents,
    tax_cents: doc.tax_cents,
    total_cents: doc.total_cents,
    converted_from_id: doc.converted_from_id,
    converted_to_id: doc.converted_to_id,
    sent_at: doc.sent_at,
    payment_reported_at: doc.payment_reported_at,
    paid_at: doc.paid_at,
    paid_via: doc.paid_via,
    last_reminded_at: doc.last_reminded_at,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
    ...(items ? { items } : {}),
  }
}

/** Assign the next per-pro, per-kind number (INV-1001 / EST-1001 …). */
export async function assignNumber(db: D1Database, proId: string, kind: string): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO document_counters (pro_id, kind, next_number) VALUES (?, ?, 1002)
       ON CONFLICT(pro_id, kind) DO UPDATE SET next_number = next_number + 1
       RETURNING next_number - 1 AS assigned`,
    )
    .bind(proId, kind)
    .first<any>()
  return row?.assigned ?? 1001
}

export async function sha256Hex(text: string): Promise<string> {
  const dig = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(dig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function newPublicToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function getProPaymentLinks(db: D1Database, proId: string): Promise<{ method: string; handle: string }[]> {
  const res = await db
    .prepare('SELECT method, handle FROM payment_links WHERE user_id = ? ORDER BY method')
    .bind(proId)
    .all<any>()
    .catch(() => ({ results: [] as any[] }))
  return (res.results ?? []).map((r: any) => ({ method: r.method, handle: r.handle }))
}

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  apple_pay: 'Apple Pay',
  zelle: 'Zelle',
  venmo: 'Venmo',
  cashapp: 'Cash App',
  paypal: 'PayPal',
}

export function money(cents: number): string {
  return `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function fmtDate(dateStr: string | null): string {
  if (!dateStr) return ''
  const d = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`)
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

/** Render the customer-facing PDF for a document. */
export async function generateDocumentPdf(env: Env, doc: any): Promise<Uint8Array> {
  const shaped = await shapeDocument(env.DB, doc)
  const items: any[] = shaped.items ?? []
  const links = await getProPaymentLinks(env.DB, doc.pro_id)

  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const RED = rgb(0.9686, 0.0, 0.1059) // logo red #F7001B
  const DARK = rgb(0.07, 0.08, 0.1)
  const MUTED = rgb(0.36, 0.4, 0.46)
  const LINE = rgb(0.89, 0.91, 0.93)

  let page = pdf.addPage([612, 792]) // US Letter
  let y = 792 - 56
  const L = 56
  const R = 612 - 56

  // Optional logo (top-left) — silently skipped if missing/unsupported.
  let textX = L
  const proRow = await env.DB
    .prepare('SELECT logo_key FROM pro_profiles WHERE user_id = ?')
    .bind(doc.pro_id)
    .first<any>()
    .catch(() => null)
  if (proRow?.logo_key) {
    try {
      const obj = await getObject(env, proRow.logo_key)
      if (obj) {
        const bytes = new Uint8Array(await obj.arrayBuffer())
        const ct = obj.httpMetadata?.contentType || ''
        const img = ct.includes('png') ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes)
        const scale = Math.min(54 / img.width, 54 / img.height, 1)
        page.drawImage(img, { x: L, y: y - 40, width: img.width * scale, height: img.height * scale })
        textX = L + 66
      }
    } catch { /* header still works without a logo */ }
  }

  const business = shaped.business_name || shaped.pro_name || 'WorkinPros Pro'
  page.drawText(business, { x: textX, y, size: 17, font: bold, color: DARK })
  y -= 18
  const contactBits = [shaped.pro_phone, shaped.pro_name && shaped.business_name ? shaped.pro_name : null]
    .filter(Boolean)
    .join('  ·  ')
  if (contactBits) page.drawText(contactBits, { x: textX, y, size: 10, font, color: MUTED })

  y -= 34
  const heading = doc.number
    ? (doc.kind === 'invoice' ? `INVOICE ${shaped.label}` : `ESTIMATE ${shaped.label}`)
    : (doc.kind === 'invoice' ? 'Invoice Preview' : 'Estimate Preview')
  page.drawText(heading, { x: L, y, size: 20, font: bold, color: RED })
  y -= 20
  const statusText =
    shaped.display_status === 'overdue'
      ? 'OVERDUE'
      : String(shaped.display_status || doc.status).replace(/_/g, ' ').toUpperCase()
  page.drawText(`Status: ${statusText}`, { x: L, y, size: 10.5, font, color: MUTED })
  const issued = (doc.sent_at || doc.created_at || '').slice(0, 10)
  if (issued) page.drawText(`Issued: ${fmtDate(issued)}`, { x: R - 170, y, size: 10.5, font, color: MUTED })
  y -= 16
  if (doc.kind === 'invoice' && doc.due_date) {
    page.drawText(`Due: ${fmtDate(doc.due_date)}`, { x: R - 170, y, size: 10.5, font: bold, color: DARK })
  }
  y -= 14
  page.drawText(`Bill to: ${shaped.customer_name || 'Customer'}`, { x: L, y, size: 11, font: bold, color: DARK })
  if (doc.title) {
    y -= 16
    page.drawText(String(doc.title).slice(0, 90), { x: L, y, size: 11, font, color: DARK })
  }

  y -= 26
  page.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 1, color: LINE })
  y -= 18
  page.drawText('Description', { x: L, y, size: 9.5, font: bold, color: MUTED })
  page.drawText('Qty', { x: R - 190, y, size: 9.5, font: bold, color: MUTED })
  page.drawText('Price', { x: R - 140, y, size: 9.5, font: bold, color: MUTED })
  page.drawText('Amount', { x: R - 62, y, size: 9.5, font: bold, color: MUTED })

  const drawItem = (it: any) => {
    y -= 18
    if (y < 150) {
      page = pdf.addPage([612, 792])
      y = 792 - 56
    }
    const desc = String(it.description || '').slice(0, 64)
    const qty = Number(it.quantity) || 0
    const amount = Math.round(qty * (Number(it.unit_price_cents) || 0))
    page.drawText(desc, { x: L, y, size: 10.5, font, color: DARK })
    page.drawText(String(qty), { x: R - 190, y, size: 10.5, font, color: DARK })
    page.drawText(money(it.unit_price_cents || 0), { x: R - 140, y, size: 10.5, font, color: DARK })
    page.drawText(money(amount), { x: R - 62, y, size: 10.5, font, color: DARK })
  }
  for (const it of items) drawItem(it)

  y -= 14
  page.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 1, color: LINE })
  const totalRow = (label: string, value: string, isBold = false, color = DARK) => {
    y -= 18
    page.drawText(label, { x: R - 190, y, size: 10.5, font: isBold ? bold : font, color })
    page.drawText(value, { x: R - 62, y, size: 10.5, font: isBold ? bold : font, color })
  }
  totalRow('Subtotal', money(doc.subtotal_cents))
  if (doc.discount_cents > 0) totalRow('Discount', `-${money(doc.discount_cents)}`)
  if (doc.tax_cents > 0) {
    const pct = (doc.tax_rate_bp / 100).toFixed(2).replace(/\.?0+$/, '')
    totalRow(`Tax (${pct}%)`, money(doc.tax_cents))
  }
  totalRow(doc.kind === 'invoice' ? 'Total due' : 'Estimate total', money(doc.total_cents), true, RED)

  if (doc.notes) {
    y -= 30
    page.drawText('Notes', { x: L, y, size: 10, font: bold, color: MUTED })
    y -= 15
    page.drawText(String(doc.notes).slice(0, 110), { x: L, y, size: 10.5, font, color: DARK })
  }

  if (links.length) {
    y -= 30
    page.drawText('How to pay', { x: L, y, size: 10, font: bold, color: MUTED })
    for (const link of links) {
      y -= 15
      page.drawText(`${PAYMENT_METHOD_LABELS[link.method] || link.method}: ${link.handle}`, {
        x: L, y, size: 10.5, font, color: DARK,
      })
    }
  }

  const footer =
    doc.kind === 'invoice'
      ? 'Payment is made directly to the contractor. WorkinPros does not process or verify this payment.'
      : 'This estimate is provided directly by the contractor. WorkinPros does not process payments.'
  page.drawText(footer, { x: L, y: 44, size: 8.5, font, color: MUTED })

  return pdf.save()
}
