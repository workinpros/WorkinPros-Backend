-- Referral program, preferred contractors, portal expiry, deadline tiers, booking payouts.

CREATE TABLE IF NOT EXISTS referral_codes (
  id              TEXT PRIMARY KEY,
  realtor_id      TEXT NOT NULL REFERENCES users(id),
  code            TEXT NOT NULL UNIQUE,
  label           TEXT,
  kind            TEXT NOT NULL DEFAULT 'general',
  welcome_message TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_referral_codes_realtor ON referral_codes(realtor_id);

CREATE TABLE IF NOT EXISTS referrals (
  id               TEXT PRIMARY KEY,
  realtor_id       TEXT NOT NULL REFERENCES users(id),
  referred_user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
  code_id          TEXT REFERENCES referral_codes(id),
  status           TEXT NOT NULL DEFAULT 'signed_up' CHECK(status IN ('signed_up','active')),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  activated_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_referrals_realtor ON referrals(realtor_id, status);

CREATE TABLE IF NOT EXISTS referral_credits (
  id          TEXT PRIMARY KEY,
  realtor_id  TEXT NOT NULL REFERENCES users(id),
  referral_id TEXT REFERENCES referrals(id),
  amount_cents INTEGER NOT NULL,
  month_key   TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(realtor_id, referral_id, month_key)
);

CREATE TABLE IF NOT EXISTS preferred_contractors (
  realtor_id  TEXT NOT NULL REFERENCES users(id),
  pro_id      TEXT NOT NULL REFERENCES users(id),
  note        TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (realtor_id, pro_id)
);

CREATE TABLE IF NOT EXISTS booking_payments (
  booking_id              TEXT PRIMARY KEY REFERENCES bookings(id),
  stripe_payment_intent_id TEXT,
  stripe_transfer_id      TEXT,
  amount_cents            INTEGER NOT NULL,
  platform_fee_cents      INTEGER NOT NULL DEFAULT 0,
  status                  TEXT NOT NULL DEFAULT 'pending',
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  captured_at             TEXT
);

ALTER TABLE portal_tokens ADD COLUMN expires_at TEXT;
ALTER TABLE deadlines ADD COLUMN reminder_stage INTEGER NOT NULL DEFAULT 0;
