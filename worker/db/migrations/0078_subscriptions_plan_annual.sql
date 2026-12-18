-- Annual Pro plan: widen the subscriptions.plan CHECK to include
-- 'pro_annual'. SQLite cannot alter a CHECK in place, so the table is
-- rebuilt with its current shape (same pattern as 0014 and 0022).
CREATE TABLE subscriptions_new (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id),
  plan                   TEXT NOT NULL CHECK(plan IN ('pro_monthly','pro_annual','realtor_monthly','homeowner_plus')),
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  status                 TEXT NOT NULL DEFAULT 'incomplete',
  current_period_end     TEXT,
  cancel_at_period_end   INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source                 TEXT NOT NULL DEFAULT 'stripe',
  external_id            TEXT,
  card_fingerprint       TEXT
);
INSERT INTO subscriptions_new (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, created_at, updated_at, source, external_id, card_fingerprint)
SELECT id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, created_at, updated_at, source, external_id, card_fingerprint FROM subscriptions;
DROP TABLE subscriptions;
ALTER TABLE subscriptions_new RENAME TO subscriptions;
CREATE UNIQUE INDEX uq_sub_user ON subscriptions(user_id);
CREATE INDEX idx_sub_stripe ON subscriptions(stripe_subscription_id);
CREATE INDEX idx_sub_external ON subscriptions(source, external_id);
