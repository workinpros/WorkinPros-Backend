-- 0005_billing.sql — Stripe subscriptions, Connect onboarding, billing events (module 10).

CREATE TABLE IF NOT EXISTS subscriptions (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id),
  plan                 TEXT NOT NULL CHECK(plan IN ('pro_monthly','realtor_annual')),
  stripe_customer_id   TEXT,
  stripe_subscription_id TEXT,
  status               TEXT NOT NULL DEFAULT 'incomplete',  -- active|trialing|past_due|canceled|incomplete
  current_period_end   TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_user ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_sub_stripe ON subscriptions(stripe_subscription_id);

CREATE TABLE IF NOT EXISTS connect_accounts (
  user_id            TEXT PRIMARY KEY REFERENCES users(id),
  stripe_account_id  TEXT,
  onboarded_at       TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Webhook events (idempotency + admin revenue view).
CREATE TABLE IF NOT EXISTS billing_events (
  id              TEXT PRIMARY KEY,
  user_id         TEXT,
  stripe_event_id TEXT UNIQUE,
  type            TEXT NOT NULL,
  amount_cents    INTEGER,
  payload         TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_billing_events_user ON billing_events(user_id);
