-- 0106_audit_rest_dec16.sql — Dec 16 audit-rest backend (additive).
-- One claim per lead-response reminder, independent of notification rows/prefs.
ALTER TABLE project_fanout ADD COLUMN response_reminder_claimed_at TEXT;
-- Public invoice/estimate links expire 90 days after issue/rotation.
ALTER TABLE documents ADD COLUMN public_token_expires_at TEXT;
UPDATE documents SET public_token_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+90 days')
 WHERE public_token_hash IS NOT NULL AND public_token_expires_at IS NULL;
-- Client Progress 30-days-after-close keys off the status change, not any edit.
ALTER TABLE transactions ADD COLUMN status_changed_at TEXT;
UPDATE transactions SET status_changed_at = updated_at WHERE status_changed_at IS NULL;
-- One repost per expired Junk It source (claim + winner).
ALTER TABLE junk_it_requests ADD COLUMN reposted_to_id TEXT;
-- 18+ attestation stamp (the signup checkbox is 18+ + Terms/Privacy).
ALTER TABLE users ADD COLUMN age_18_attested_at TEXT;
-- Save history for Insights: unsaving no longer erases that a save happened.
CREATE TABLE IF NOT EXISTS profile_save_events (
  id TEXT PRIMARY KEY,
  profile_user_id TEXT NOT NULL,
  saver_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_profile_save_events_profile ON profile_save_events(profile_user_id, created_at);
INSERT OR IGNORE INTO profile_save_events (id, profile_user_id, saver_id, created_at)
  SELECT 'backfill-pro-' || homeowner_id || '-' || pro_id, pro_id, homeowner_id, created_at FROM saved_pros;
INSERT OR IGNORE INTO profile_save_events (id, profile_user_id, saver_id, created_at)
  SELECT 'backfill-realtor-' || homeowner_id || '-' || realtor_id, realtor_id, homeowner_id, created_at FROM saved_realtors;
