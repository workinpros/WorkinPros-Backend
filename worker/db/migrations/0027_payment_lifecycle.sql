-- Split the homeowner charge and the pro payout into independent lifecycles.
-- Before this, one `status` column carried both: after the charge captured, the payout
-- logic saw 'captured' and skipped the transfer — pros were never paid in live mode.
--
-- charge_status: none | pending | captured | refunded | void
-- payout_status: none | held | pending_connect | pending_funds | pending_charge | released

ALTER TABLE booking_payments ADD COLUMN charge_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE booking_payments ADD COLUMN payout_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE booking_payments ADD COLUMN stripe_refund_id TEXT;
ALTER TABLE booking_payments ADD COLUMN refunded_at TEXT;
ALTER TABLE booking_payments ADD COLUMN released_at TEXT;

-- Backfill from the legacy single-status rows.
UPDATE booking_payments SET charge_status = 'pending' WHERE status = 'pending';
UPDATE booking_payments SET charge_status = 'captured', payout_status = 'pending_connect' WHERE status = 'pending_connect';
UPDATE booking_payments SET charge_status = 'captured', payout_status = 'pending_funds' WHERE status = 'pending_funds';
-- 'captured' rows: transfer id present means the payout went out; otherwise funds are held.
UPDATE booking_payments SET charge_status = 'captured',
  payout_status = CASE WHEN stripe_transfer_id IS NOT NULL THEN 'released' ELSE 'held' END,
  released_at = CASE WHEN stripe_transfer_id IS NOT NULL THEN captured_at ELSE NULL END
WHERE status = 'captured';
