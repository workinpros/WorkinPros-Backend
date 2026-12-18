-- 0022_realtor_monthly.sql — Realtors are billed MONTHLY (was annual). Rename the plan key
-- realtor_annual → realtor_monthly. SQLite can't alter a CHECK constraint, so rebuild the table
-- (same pattern as 0014) and — learned in 0015 — recreate the indexes the rebuild drops:
-- upsertSubscription() relies on ON CONFLICT(user_id), which silently requires uq_sub_user.
--
-- Note: any pre-existing Stripe subscription created against the old annual price keeps its
-- Stripe schedule until it is rolled to a new price (the admin plan-pricing tool does this).

CREATE TABLE subscriptions_new (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id),
  plan                   TEXT NOT NULL CHECK(plan IN ('pro_monthly','realtor_monthly','homeowner_plus')),
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  status                 TEXT NOT NULL DEFAULT 'incomplete',
  current_period_end     TEXT,
  cancel_at_period_end   INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO subscriptions_new
  SELECT id, user_id,
         CASE WHEN plan = 'realtor_annual' THEN 'realtor_monthly' ELSE plan END,
         stripe_customer_id, stripe_subscription_id, status, current_period_end,
         cancel_at_period_end, created_at, updated_at
  FROM subscriptions;
DROP TABLE subscriptions;
ALTER TABLE subscriptions_new RENAME TO subscriptions;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_user ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_sub_stripe ON subscriptions(stripe_subscription_id);

-- The cached Stripe price id for the old annual plan no longer applies.
DELETE FROM app_config WHERE key = 'stripe_price_realtor_annual';
