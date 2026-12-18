-- Phase 2: unified subscription backend.
-- One membership row per user (existing uq_sub_user) now records WHICH rail
-- owns it: 'stripe' | 'apple' | 'google'. Stripe rows are backfilled from
-- their stripe_subscription_id. Every paid period from every rail lands in
-- subscription_payment_periods with a globally unique payment id, which is
-- what makes duplicate payments and duplicate commissions detectable across
-- providers. Commissions gain a dispute freeze (frozen_at/dispute_id) used by
-- the chargeback flow; frozen rows keep their status and simply cannot
-- release, be claimed for payout, or count as available until the dispute
-- settles.
ALTER TABLE subscriptions ADD COLUMN source TEXT NOT NULL DEFAULT 'stripe';
ALTER TABLE subscriptions ADD COLUMN external_id TEXT;
ALTER TABLE subscriptions ADD COLUMN card_fingerprint TEXT;
UPDATE subscriptions
   SET external_id = stripe_subscription_id
 WHERE external_id IS NULL AND stripe_subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sub_external ON subscriptions(source, external_id);

CREATE TABLE IF NOT EXISTS subscription_payment_periods (
  id                       TEXT PRIMARY KEY,
  user_id                  TEXT NOT NULL,
  source                   TEXT NOT NULL,
  external_subscription_id TEXT,
  external_payment_id      TEXT NOT NULL UNIQUE,
  plan                     TEXT,
  amount_cents             INTEGER NOT NULL DEFAULT 0,
  period_start             TEXT,
  period_end               TEXT,
  card_fingerprint         TEXT,
  created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_periods_user ON subscription_payment_periods(user_id, period_start);
CREATE INDEX IF NOT EXISTS idx_periods_fingerprint ON subscription_payment_periods(card_fingerprint);

ALTER TABLE representative_commissions ADD COLUMN payment_period_id TEXT;
ALTER TABLE representative_commissions ADD COLUMN dispute_id TEXT;
ALTER TABLE representative_commissions ADD COLUMN frozen_at TEXT;
CREATE INDEX IF NOT EXISTS idx_rep_commissions_dispute ON representative_commissions(dispute_id);
