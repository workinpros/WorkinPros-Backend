-- Phase 5B: profile depth.
-- Per-category review scores (nullable — reviews written before this migration keep NULL,
-- so averages must be computed over rows that actually have a score).
ALTER TABLE reviews ADD COLUMN rating_quality INTEGER;
ALTER TABLE reviews ADD COLUMN rating_communication INTEGER;
ALTER TABLE reviews ADD COLUMN rating_timeliness INTEGER;
ALTER TABLE reviews ADD COLUMN rating_value INTEGER;

-- Pro-authored credentials (JSON array of { name, issuer, year }). Self-reported:
-- WorkinPros does not verify these, and the UI labels them as such.
ALTER TABLE pro_profiles ADD COLUMN certifications TEXT NOT NULL DEFAULT '[]';

-- Supports completed-job counts and first-response lookups on the public profile.
CREATE INDEX IF NOT EXISTS idx_bookings_pro_status ON bookings(pro_id, status);
CREATE INDEX IF NOT EXISTS idx_msg_conv_sender ON messages(conversation_id, sender_id, created_at);
