-- Realtor registration attestation (Gabriel, Nov 24): the license-review
-- system is removed; realtors instead self-confirm at signup that they are
-- legally authorized to provide real estate services in their areas.
ALTER TABLE pending_signups ADD COLUMN attested_authorized INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN authorized_attested_at TEXT;
