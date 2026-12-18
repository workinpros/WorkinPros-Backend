import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeTotals, displayStatus, docLabel, addDays } from './services/documents'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import type { Env, Vars } from './types'
import { documentsRouter } from './routes/documents'
import { readDocumentPdfLink, signDocumentPdfLink } from './services/documentPdfLink'

test('totals: simple sum, no tax or discount', () => {
  const t = computeTotals(
    [
      { description: 'Labor', quantity: 2, unit_price_cents: 15000 },
      { description: 'Materials', quantity: 1, unit_price_cents: 4999 },
    ],
    0, null, 0,
  )
  assert.equal(t.subtotal_cents, 34999)
  assert.equal(t.discount_cents, 0)
  assert.equal(t.tax_cents, 0)
  assert.equal(t.total_cents, 34999)
})

test('totals: fractional quantity rounds per line', () => {
  const t = computeTotals([{ description: 'Hours', quantity: 1.5, unit_price_cents: 3333 }], 0, null, 0)
  assert.equal(t.subtotal_cents, 5000) // 1.5 * 3333 = 4999.5 -> 5000
})

test('totals: percent discount applies before tax', () => {
  const t = computeTotals(
    [{ description: 'Job', quantity: 1, unit_price_cents: 100000 }],
    1000, // 10% tax
    'percent', 1000, // 10% discount
  )
  assert.equal(t.subtotal_cents, 100000)
  assert.equal(t.discount_cents, 10000)
  assert.equal(t.tax_cents, 9000) // 10% of 90000
  assert.equal(t.total_cents, 99000)
})

test('totals: dollar discount is capped at the subtotal', () => {
  const t = computeTotals(
    [{ description: 'Job', quantity: 1, unit_price_cents: 5000 }],
    0, 'amount', 999999,
  )
  assert.equal(t.discount_cents, 5000)
  assert.equal(t.total_cents, 0)
})

test('totals: fractional tax rate (7.25%) rounds to cents', () => {
  const t = computeTotals([{ description: 'Job', quantity: 1, unit_price_cents: 10000 }], 725, null, 0)
  assert.equal(t.tax_cents, 725)
  assert.equal(t.total_cents, 10725)
})

test('displayStatus: overdue is derived from due date, never stored', () => {
  const doc = { kind: 'invoice', status: 'sent', due_date: '2026-11-10' }
  assert.equal(displayStatus(doc, '2026-11-09'), 'sent')
  assert.equal(displayStatus(doc, '2026-11-10'), 'sent') // due today is not overdue
  assert.equal(displayStatus(doc, '2026-11-11'), 'overdue')
  // Paid / reported invoices never show overdue.
  assert.equal(displayStatus({ ...doc, status: 'paid' }, '2026-12-01'), 'paid')
  assert.equal(displayStatus({ ...doc, status: 'payment_reported' }, '2026-12-01'), 'payment_reported')
  // Estimates never show overdue.
  assert.equal(displayStatus({ kind: 'estimate', status: 'sent', due_date: '2026-11-10' }, '2026-12-01'), 'sent')
})

test('docLabel: INV/EST prefixes with per-pro numbers', () => {
  assert.equal(docLabel({ kind: 'invoice', number: 1001 }), 'INV-1001')
  assert.equal(docLabel({ kind: 'estimate', number: 1002 }), 'EST-1002')
  assert.equal(docLabel({ kind: 'invoice', number: null }), 'INV')
})

test('addDays: due-date math across month boundaries', () => {
  assert.equal(addDays('2026-11-18', 7), '2026-11-25')
  assert.equal(addDays('2026-11-29', 7), '2026-12-06')
  assert.equal(addDays('2026-11-18', 0), '2026-11-18')
})


// ---------- Regression: deleting a conversion-linked draft ----------
//
// Bug (found in website invoice testing, Nov 18 2026): DELETE
// /documents/:id on the invoice draft created by an estimate conversion
// returned HTTP 500 and the document survived. Migration 0079 declares
// documents.converted_to_id as REFERENCES documents(id), and the source
// estimate still pointed at the draft, so the DELETE violated the
// self-FK. The handler now clears both conversion-link directions on
// counterpart rows before deleting. These tests run the real router
// against node:sqlite with PRAGMA foreign_keys = ON (D1 enforces FKs;
// without the pragma the bug cannot reproduce in this harness).

function documentsDeleteHarness() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  sqlite.exec(`
CREATE TABLE users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT NOT NULL, full_name TEXT,
  phone TEXT, address TEXT, avatar_key TEXT, status TEXT NOT NULL DEFAULT 'active',
  pro_signup_payment_required INTEGER DEFAULT 0, deleted_at TEXT, updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at TEXT, created_at TEXT, user_agent TEXT);
CREATE TABLE pro_profiles (
  user_id TEXT PRIMARY KEY, business_name TEXT, logo_key TEXT, service_area_zip TEXT,
  last_tax_rate_bp INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('invoice', 'estimate')),
  pro_id TEXT NOT NULL REFERENCES users(id),
  customer_user_id TEXT REFERENCES users(id),
  customer_name TEXT, customer_email TEXT, customer_phone TEXT,
  conversation_id TEXT, booking_id TEXT, project_id TEXT,
  number INTEGER,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'payment_reported', 'paid',
                      'accepted', 'declined', 'converted', 'cancelled')),
  title TEXT, notes TEXT,
  due_days INTEGER NOT NULL DEFAULT 7, due_date TEXT,
  tax_rate_bp INTEGER NOT NULL DEFAULT 0,
  discount_type TEXT CHECK (discount_type IN ('amount', 'percent')),
  discount_value INTEGER NOT NULL DEFAULT 0,
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  public_token_hash TEXT,
  converted_from_id TEXT REFERENCES documents(id),
  converted_to_id TEXT REFERENCES documents(id),
  client_id TEXT, sent_at TEXT, payment_reported_at TEXT, paid_at TEXT,
  paid_via TEXT CHECK (paid_via IN ('customer_report', 'pro_marked')),
  last_reminded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE document_items (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  description TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1,
  unit_price_cents INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE document_counters (
  pro_id TEXT NOT NULL, kind TEXT NOT NULL,
  next_number INTEGER NOT NULL DEFAULT 1001,
  PRIMARY KEY (pro_id, kind)
);
`)
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            sql, args,
            async run() {
              const r = sqlite.prepare(sql).run(...(args as never[]))
              return { meta: { changes: Number(r.changes ?? 0) } }
            },
            async first<T>() { return (sqlite.prepare(sql).get(...(args as never[])) as T | undefined) ?? null },
            async all() { return { results: sqlite.prepare(sql).all(...(args as never[])) } },
          }
        },
      }
    },
    async batch(stmts: { sql: string; args: unknown[] }[]) {
      return stmts.map((st) => {
        const r = sqlite.prepare(st.sql).run(...(st.args as never[]))
        return { meta: { changes: Number(r.changes ?? 0) } }
      })
    },
  } as unknown as D1Database

  const now = new Date().toISOString()
  for (const [id, role] of [['pro-1', 'pro'], ['home-1', 'homeowner']] as const) {
    sqlite.prepare('INSERT INTO users (id, role, email, full_name) VALUES (?, ?, ?, ?)').run(id, role, `${id}@x.com`, id)
    const hash = createHash('sha256').update(`tok-${id}`).digest('hex')
    sqlite.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`s-${id}`, id, hash, '2030-01-01T00:00:00.000Z', now)
  }
  sqlite.prepare('INSERT INTO pro_profiles (user_id, business_name) VALUES (?, ?)').run('pro-1', 'Pro One')

  const app = new Hono<{ Bindings: Env; Variables: Vars }>()
  app.route('/api', documentsRouter)
  const env = { DB: db, SESSION_HMAC_KEY: 'test-pdf-link-key' } as unknown as Env
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  const call = async (method: string, path: string, token: string) =>
    app.fetch(new Request(`http://t${path}`, { method, headers: { authorization: `Bearer ${token}` } }), env, ctx)
  return { sqlite, call }
}

test('delete: the invoice draft created by a conversion can be deleted', async () => {
  const { sqlite, call } = documentsDeleteHarness()
  // An accepted estimate, straight in the table (accept itself is
  // covered elsewhere); convert through the real route.
  sqlite.prepare(
    `INSERT INTO documents (id, kind, pro_id, customer_user_id, status, number, title, subtotal_cents, total_cents)
     VALUES ('est-1', 'estimate', 'pro-1', 'home-1', 'accepted', 1001, 'Deck work', 50000, 50000)`,
  ).run()
  sqlite.prepare(
    `INSERT INTO document_items (id, document_id, description, quantity, unit_price_cents, position)
     VALUES ('it-1', 'est-1', 'Labor', 1, 50000, 0)`,
  ).run()

  const conv = await call('POST', '/api/documents/est-1/convert', 'tok-pro-1')
  assert.equal(conv.status, 201)
  const convBody = (await conv.json()) as any
  const invoiceId = convBody.document.id as string
  assert.equal(convBody.document.converted_from_id, 'est-1')
  const estAfter = sqlite.prepare('SELECT status, converted_to_id FROM documents WHERE id = ?').get('est-1') as any
  assert.equal(estAfter.status, 'converted')
  assert.equal(estAfter.converted_to_id, invoiceId)

  // The regression: this DELETE used to 500 on the converted_to_id FK.
  const del = await call('DELETE', `/api/documents/${invoiceId}`, 'tok-pro-1')
  assert.equal(del.status, 200)
  assert.equal(((await del.json()) as any).ok, true)

  const gone = sqlite.prepare('SELECT COUNT(*) AS n FROM documents WHERE id = ?').get(invoiceId) as any
  assert.equal(gone.n, 0)
  const itemsGone = sqlite.prepare('SELECT COUNT(*) AS n FROM document_items WHERE document_id = ?').get(invoiceId) as any
  assert.equal(itemsGone.n, 0)
  // The estimate survives; its link to the deleted draft is cleared.
  const estFinal = sqlite.prepare('SELECT status, converted_to_id FROM documents WHERE id = ?').get('est-1') as any
  assert.equal(estFinal.status, 'converted')
  assert.equal(estFinal.converted_to_id, null)

  // The drafts-only rule is unchanged: the converted estimate itself
  // still cannot be deleted.
  const delEst = await call('DELETE', '/api/documents/est-1', 'tok-pro-1')
  assert.equal(delEst.status, 409)
})

test('delete: unlinked draft deletes fine, sent document is still refused', async () => {
  const { sqlite, call } = documentsDeleteHarness()
  sqlite.prepare(
    `INSERT INTO documents (id, kind, pro_id, customer_user_id, status, title, subtotal_cents, total_cents)
     VALUES ('inv-plain', 'invoice', 'pro-1', 'home-1', 'draft', 'Plain', 1000, 1000)`,
  ).run()
  const del = await call('DELETE', '/api/documents/inv-plain', 'tok-pro-1')
  assert.equal(del.status, 200)
  const gone = sqlite.prepare('SELECT COUNT(*) AS n FROM documents WHERE id = ?').get('inv-plain') as any
  assert.equal(gone.n, 0)

  sqlite.prepare(
    `INSERT INTO documents (id, kind, pro_id, customer_user_id, status, number, title, subtotal_cents, total_cents)
     VALUES ('inv-sent', 'invoice', 'pro-1', 'home-1', 'sent', 1002, 'Sent', 1000, 1000)`,
  ).run()
  const delSent = await call('DELETE', '/api/documents/inv-sent', 'tok-pro-1')
  assert.equal(delSent.status, 409)
  const survives = sqlite.prepare('SELECT COUNT(*) AS n FROM documents WHERE id = ?').get('inv-sent') as any
  assert.equal(survives.n, 1)
})

// p341: signed five-minute PDF view links. The app used to mint a
// public share link per PDF tap, which rotated the customer's
// secure link and 403d for the homeowner.
test('pdf-link: pro and customer get an inline PDF; the share link never rotates', async () => {
  const { sqlite, call } = documentsDeleteHarness()
  sqlite.prepare(
    `INSERT INTO documents (id, kind, pro_id, customer_user_id, status, number, title, subtotal_cents, total_cents, public_token_hash)
     VALUES ('inv-pdf', 'invoice', 'pro-1', 'home-1', 'sent', 1003, 'Roof', 1000, 1000, 'keep-me')`,
  ).run()
  for (const tok of ['tok-pro-1', 'tok-home-1']) {
    const res = await call('GET', '/api/documents/inv-pdf/pdf-link', tok)
    assert.equal(res.status, 200, tok)
    assert.match(res.headers.get('cache-control') || '', /no-store/)
    const body = (await res.json()) as any
    assert.match(body.pdf_url, /^http:\/\/t\/api\/public\/document-pdf\//)
    assert.ok(body.expires_at > Date.now() && body.expires_at <= Date.now() + 5 * 60_000 + 1000)
    const view = await call('GET', new URL(body.pdf_url).pathname, '')
    assert.equal(view.status, 200)
    assert.equal(view.headers.get('content-type'), 'application/pdf')
    assert.match(view.headers.get('content-disposition') || '', /^inline; filename="INV-1003\.pdf"$/)
    const bytes = new Uint8Array(await view.arrayBuffer())
    assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), '%PDF-')
  }
  const row = sqlite.prepare('SELECT public_token_hash FROM documents WHERE id = ?').get('inv-pdf') as any
  assert.equal(row.public_token_hash, 'keep-me')
})

test('pdf-link: drafts, strangers, tampered and expired links are refused', async () => {
  const { sqlite, call } = documentsDeleteHarness()
  sqlite.prepare(
    `INSERT INTO documents (id, kind, pro_id, customer_user_id, status, title, subtotal_cents, total_cents)
     VALUES ('inv-draft', 'invoice', 'pro-1', 'home-1', 'draft', 'Draft', 1000, 1000)`,
  ).run()
  assert.equal((await call('GET', '/api/documents/inv-draft/pdf-link', 'tok-pro-1')).status, 409)
  assert.equal((await call('GET', '/api/documents/missing/pdf-link', 'tok-pro-1')).status, 404)
  assert.equal((await call('GET', '/api/public/document-pdf/garbage.token', '')).status, 404)

  const env = { SESSION_HMAC_KEY: 'k1' } as unknown as Env
  const signed = await signDocumentPdfLink(env, 'd1', 'u1', 1_000_000)
  assert.deepEqual(await readDocumentPdfLink(env, signed.token, 1_000_000), {
    documentId: 'd1', userId: 'u1', expiresAt: 1_300_000,
  })
  assert.equal(await readDocumentPdfLink(env, signed.token, 1_300_000), null)
  assert.equal(await readDocumentPdfLink({ SESSION_HMAC_KEY: 'k2' } as unknown as Env, signed.token, 1_000_000), null)
  const tampered = signed.token.slice(0, -1) + (signed.token.endsWith('0') ? '1' : '0')
  assert.equal(await readDocumentPdfLink(env, tampered, 1_000_000), null)
})
