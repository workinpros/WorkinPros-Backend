-- Dec 16 money fixes: one in-flight Stripe creation per user, refund
-- tombstones (a refund may arrive before the paid period), and held
-- paid signups for social/add-role as well as email.
CREATE TABLE IF NOT EXISTS billing_operation_claims (
  user_id TEXT PRIMARY KEY,
  claim TEXT NOT NULL,
  kind TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS billing_refund_tombstones (
  source TEXT NOT NULL,
  external_payment_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (source, external_payment_id)
);
ALTER TABLE pending_signups ADD COLUMN origin TEXT;
ALTER TABLE pending_signups ADD COLUMN auth_provider TEXT;
ALTER TABLE pending_signups ADD COLUMN apple_sub TEXT;
ALTER TABLE pending_signups ADD COLUMN avatar_key TEXT;
ALTER TABLE pending_signups ADD COLUMN profile_json TEXT;
ALTER TABLE pending_signups ADD COLUMN source_user_id TEXT;
ALTER TABLE pending_signups ADD COLUMN completion_claim TEXT;
ALTER TABLE pending_signups ADD COLUMN completion_claim_expires_at TEXT;
ALTER TABLE pending_signups ADD COLUMN created_user_id TEXT;
