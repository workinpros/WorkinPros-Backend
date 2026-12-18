-- Affiliate commission ledger: AVAILABLE/CANCELED statuses, payout batches, settings-safe snapshots.
-- Does not rewrite existing release_at values. Does not store bank account numbers.

PRAGMA foreign_keys = OFF;

CREATE TABLE representative_commissions_0059 (
  id                          TEXT PRIMARY KEY,
  representative_id           TEXT NOT NULL REFERENCES users(id),
  service_provider_id         TEXT NOT NULL REFERENCES users(id),
  stripe_invoice_id           TEXT NOT NULL UNIQUE,
  stripe_payment_intent_id    TEXT,
  stripe_transfer_id          TEXT,
  stripe_transfer_reversal_id TEXT,
  amount_cents                INTEGER NOT NULL,
  platform_amount_cents       INTEGER NOT NULL,
  status                      TEXT NOT NULL
                                CHECK(status IN ('pending','available','processing','paid','failed','canceled','reversed')),
  billing_period_start        TEXT,
  billing_period_end          TEXT,
  failed_reason               TEXT,
  created_at                  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  paid_at                     TEXT,
  reversed_at                 TEXT,
  release_at                  TEXT,
  available_at                TEXT,
  canceled_at                 TEXT,
  canceled_reason             TEXT,
  payout_id                   TEXT,
  hold_days                   INTEGER,
  payment_at                  TEXT
);

INSERT INTO representative_commissions_0059 (
  id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
  stripe_transfer_id, stripe_transfer_reversal_id, amount_cents, platform_amount_cents, status,
  billing_period_start, billing_period_end, failed_reason, created_at, paid_at, reversed_at,
  release_at, available_at, canceled_at, canceled_reason, payout_id, hold_days, payment_at
)
SELECT
  id, representative_id, service_provider_id, stripe_invoice_id, stripe_payment_intent_id,
  stripe_transfer_id, stripe_transfer_reversal_id, amount_cents, platform_amount_cents,
  CASE WHEN status = 'reversed' THEN 'canceled' ELSE status END,
  billing_period_start, billing_period_end, failed_reason, created_at, paid_at, reversed_at,
  release_at, NULL,
  CASE WHEN status = 'reversed' THEN reversed_at ELSE NULL END,
  CASE WHEN status = 'reversed' THEN COALESCE(failed_reason, 'reversed') ELSE NULL END,
  NULL, 30, created_at
FROM representative_commissions;

DROP TABLE representative_commissions;
ALTER TABLE representative_commissions_0059 RENAME TO representative_commissions;

CREATE INDEX IF NOT EXISTS idx_rep_commissions_rep
  ON representative_commissions(representative_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rep_commissions_provider
  ON representative_commissions(service_provider_id);
CREATE INDEX IF NOT EXISTS idx_rep_commissions_status_release
  ON representative_commissions(status, release_at);
CREATE INDEX IF NOT EXISTS idx_rep_commissions_payout
  ON representative_commissions(payout_id);

CREATE TABLE IF NOT EXISTS representative_payouts (
  id                   TEXT PRIMARY KEY,
  representative_id    TEXT NOT NULL REFERENCES users(id),
  amount_cents         INTEGER NOT NULL,
  commission_count     INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL
                         CHECK(status IN ('pending','processing','paid','failed')),
  period_key           TEXT NOT NULL,
  stripe_transfer_id   TEXT,
  failure_reason       TEXT,
  retry_count          INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_at         TEXT,
  paid_at              TEXT,
  UNIQUE(representative_id, period_key)
);
CREATE INDEX IF NOT EXISTS idx_rep_payouts_rep
  ON representative_payouts(representative_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rep_payouts_status
  ON representative_payouts(status, created_at);

CREATE TABLE IF NOT EXISTS representative_payout_items (
  id              TEXT PRIMARY KEY,
  payout_id       TEXT NOT NULL REFERENCES representative_payouts(id),
  commission_id   TEXT NOT NULL UNIQUE REFERENCES representative_commissions(id),
  amount_cents    INTEGER NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_rep_payout_items_payout
  ON representative_payout_items(payout_id);

CREATE TABLE IF NOT EXISTS representative_ledger_events (
  id                  TEXT PRIMARY KEY,
  action              TEXT NOT NULL,
  representative_id   TEXT,
  commission_id       TEXT,
  payout_id           TEXT,
  actor_id            TEXT,
  detail              TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_rep_ledger_created
  ON representative_ledger_events(created_at);

ALTER TABLE representatives ADD COLUMN payouts_enabled INTEGER NOT NULL DEFAULT 1;

PRAGMA foreign_keys = ON;
