-- Referral credit redemptions + no-quote reminder tracking.

CREATE TABLE IF NOT EXISTS referral_credit_redemptions (
  id           TEXT PRIMARY KEY,
  realtor_id   TEXT NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL,
  note         TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_ref_redemptions_realtor ON referral_credit_redemptions(realtor_id);

ALTER TABLE projects ADD COLUMN no_quote_notified_at TEXT;
