-- 0006_realtor_tools.sql — Realtor core (clients, module 13) + advanced (transactions, module 14).

CREATE TABLE IF NOT EXISTS clients (
  id         TEXT PRIMARY KEY,
  realtor_id TEXT NOT NULL REFERENCES users(id),
  name       TEXT NOT NULL,
  email      TEXT,
  phone      TEXT,
  address    TEXT,
  notes      TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_clients_realtor ON clients(realtor_id);

-- Per-deal workspace.
CREATE TABLE IF NOT EXISTS transactions (
  id               TEXT PRIMARY KEY,
  realtor_id       TEXT NOT NULL REFERENCES users(id),
  client_id        TEXT REFERENCES clients(id),
  property_address TEXT NOT NULL,
  side             TEXT CHECK(side IN ('buyer','seller','both')),
  status           TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','closed','cancelled')),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_realtor ON transactions(realtor_id);

CREATE TABLE IF NOT EXISTS checklist_items (
  id             TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  label          TEXT NOT NULL,
  assignee       TEXT,
  is_complete    INTEGER NOT NULL DEFAULT 0,
  sort           INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_checklist_tx ON checklist_items(transaction_id, sort);

CREATE TABLE IF NOT EXISTS deadlines (
  id             TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  kind           TEXT NOT NULL,   -- inspection|appraisal|financing|closing|custom
  label          TEXT,
  due_at         TEXT NOT NULL,
  reminded_at    TEXT,
  is_done        INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_deadlines_tx ON deadlines(transaction_id, due_at);
CREATE INDEX IF NOT EXISTS idx_deadlines_due ON deadlines(due_at, reminded_at);

CREATE TABLE IF NOT EXISTS inspection_items (
  id                   TEXT PRIMARY KEY,
  transaction_id       TEXT NOT NULL REFERENCES transactions(id),
  finding              TEXT NOT NULL,
  severity             TEXT,
  converted_project_id TEXT REFERENCES projects(id),
  status               TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','routed','resolved')),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_inspection_tx ON inspection_items(transaction_id);

-- Tokenized, read-mostly client portal view.
CREATE TABLE IF NOT EXISTS portal_tokens (
  id             TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  token_hash     TEXT NOT NULL UNIQUE,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
