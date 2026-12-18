-- Phase 1 compatibility: add ledger columns that 0059 did not have.
-- Production already has representative_ledger_events from 0059 (action, payout_id,
-- actor_id, detail) but not amount_cents or idempotency_key.
--
-- Does NOT rebuild or drop representative_commissions.
-- Does NOT remove bank/payout columns or tables.
-- Does NOT change commission rows or statuses.

ALTER TABLE representative_ledger_events ADD COLUMN amount_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE representative_ledger_events ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_rep_ledger_idempotency
  ON representative_ledger_events(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rep_ledger_rep
  ON representative_ledger_events(representative_id, created_at);
