-- Pro verification submissions (Tier 1 = licensed & insured docs; Tier 2 = basic).
-- Admin reviews and approves/denies; the outcome is denormalized onto pro_profiles
-- so the public profile badge and directory can read it without a join.
CREATE TABLE IF NOT EXISTS pro_verifications (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL UNIQUE REFERENCES users(id),
  tier                 INTEGER NOT NULL DEFAULT 1,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied')),
  license_number       TEXT,
  insurance_key        TEXT,
  business_license_key TEXT,
  other_keys           TEXT NOT NULL DEFAULT '[]',
  notes                TEXT,
  reviewer_id          TEXT,
  submitted_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reviewed_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_pro_verifications_status ON pro_verifications(status, submitted_at);

ALTER TABLE pro_profiles ADD COLUMN verified_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE pro_profiles ADD COLUMN verified_tier INTEGER NOT NULL DEFAULT 0;
