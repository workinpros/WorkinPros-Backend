-- 0079: Invoices & Estimates for Pros ("documents").
-- One documents table for both kinds; line items in document_items.
-- Invoice/estimate numbers are assigned at SEND time from document_counters
-- (per pro, per kind, starting at 1001 -> INV-1001 / EST-1001).
-- Overdue is never stored: it is derived from status='sent' + due_date < today.
-- Public share links store only the SHA-256 hash of the token (portal pattern).

CREATE TABLE IF NOT EXISTS documents (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('invoice', 'estimate')),
  pro_id             TEXT NOT NULL REFERENCES users(id),
  customer_user_id   TEXT REFERENCES users(id),
  customer_name      TEXT,
  customer_email     TEXT,
  customer_phone     TEXT,
  conversation_id    TEXT REFERENCES conversations(id),
  booking_id         TEXT REFERENCES bookings(id),
  project_id         TEXT REFERENCES projects(id),
  number             INTEGER,
  status             TEXT NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'sent', 'payment_reported', 'paid',
                                       'accepted', 'declined', 'converted', 'cancelled')),
  title              TEXT,
  notes              TEXT,
  due_days           INTEGER NOT NULL DEFAULT 7,
  due_date           TEXT,
  tax_rate_bp        INTEGER NOT NULL DEFAULT 0,
  discount_type      TEXT CHECK (discount_type IN ('amount', 'percent')),
  discount_value     INTEGER NOT NULL DEFAULT 0,
  subtotal_cents     INTEGER NOT NULL DEFAULT 0,
  discount_cents     INTEGER NOT NULL DEFAULT 0,
  tax_cents          INTEGER NOT NULL DEFAULT 0,
  total_cents        INTEGER NOT NULL DEFAULT 0,
  public_token_hash  TEXT,
  converted_from_id  TEXT REFERENCES documents(id),
  converted_to_id    TEXT REFERENCES documents(id),
  client_id          TEXT,
  sent_at            TEXT,
  payment_reported_at TEXT,
  paid_at            TEXT,
  paid_via           TEXT CHECK (paid_via IN ('customer_report', 'pro_marked')),
  last_reminded_at   TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_documents_pro ON documents(pro_id, kind, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_documents_customer ON documents(customer_user_id, kind, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_documents_conversation ON documents(conversation_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_token ON documents(public_token_hash) WHERE public_token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_client ON documents(pro_id, client_id) WHERE client_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS document_items (
  id               TEXT PRIMARY KEY,
  document_id      TEXT NOT NULL REFERENCES documents(id),
  description      TEXT NOT NULL,
  quantity         REAL NOT NULL DEFAULT 1,
  unit_price_cents INTEGER NOT NULL DEFAULT 0,
  position         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_document_items_doc ON document_items(document_id, position);

CREATE TABLE IF NOT EXISTS document_counters (
  pro_id      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  next_number INTEGER NOT NULL DEFAULT 1001,
  PRIMARY KEY (pro_id, kind)
);

-- Remember the pro's last-used tax rate so the next invoice pre-fills it.
ALTER TABLE pro_profiles ADD COLUMN last_tax_rate_bp INTEGER NOT NULL DEFAULT 0;
