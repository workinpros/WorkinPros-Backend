-- One person, multiple portals: the same email may now hold one account PER ROLE
-- (homeowner + pro + realtor). email was column-UNIQUE in 0001, so users must be
-- rebuilt with UNIQUE(email, role).
--
-- D1 gotcha: DROP TABLE on a parent whose children hold referencing ROWS fails the
-- migration even with defer_foreign_keys (the deferred-violation counter never
-- decrements via rename/re-insert on D1). So every table that transitively
-- references users first parks its rows in a temp bak table, children are emptied
-- leaf-first, users is swapped while nothing references it, then rows are restored
-- parents-first. Constraints are never violated at any point.
PRAGMA defer_foreign_keys = ON;

-- 1) Park every affected table's rows (bak tables carry no constraints).
CREATE TABLE mig28_admin_actions AS SELECT * FROM admin_actions;
CREATE TABLE mig28_bookings AS SELECT * FROM bookings;
CREATE TABLE mig28_charities AS SELECT * FROM charities;
CREATE TABLE mig28_clients AS SELECT * FROM clients;
CREATE TABLE mig28_connect_accounts AS SELECT * FROM connect_accounts;
CREATE TABLE mig28_contact_submissions AS SELECT * FROM contact_submissions;
CREATE TABLE mig28_conversations AS SELECT * FROM conversations;
CREATE TABLE mig28_email_tokens AS SELECT * FROM email_tokens;
CREATE TABLE mig28_lead_preferences AS SELECT * FROM lead_preferences;
CREATE TABLE mig28_media AS SELECT * FROM media;
CREATE TABLE mig28_messages AS SELECT * FROM messages;
CREATE TABLE mig28_notification_preferences AS SELECT * FROM notification_preferences;
CREATE TABLE mig28_notifications AS SELECT * FROM notifications;
CREATE TABLE mig28_post_events AS SELECT * FROM post_events;
CREATE TABLE mig28_preferred_contractors AS SELECT * FROM preferred_contractors;
CREATE TABLE mig28_pro_availability AS SELECT * FROM pro_availability;
CREATE TABLE mig28_pro_profiles AS SELECT * FROM pro_profiles;
CREATE TABLE mig28_pro_verifications AS SELECT * FROM pro_verifications;
CREATE TABLE mig28_profile_photos AS SELECT * FROM profile_photos;
CREATE TABLE mig28_profile_views AS SELECT * FROM profile_views;
CREATE TABLE mig28_projects AS SELECT * FROM projects;
CREATE TABLE mig28_quick_jobs AS SELECT * FROM quick_jobs;
CREATE TABLE mig28_quotes AS SELECT * FROM quotes;
CREATE TABLE mig28_realtor_leads AS SELECT * FROM realtor_leads;
CREATE TABLE mig28_realtor_profiles AS SELECT * FROM realtor_profiles;
CREATE TABLE mig28_referral_codes AS SELECT * FROM referral_codes;
CREATE TABLE mig28_referral_credit_redemptions AS SELECT * FROM referral_credit_redemptions;
CREATE TABLE mig28_referrals AS SELECT * FROM referrals;
CREATE TABLE mig28_reports AS SELECT * FROM reports;
CREATE TABLE mig28_reviews AS SELECT * FROM reviews;
CREATE TABLE mig28_saved_leads AS SELECT * FROM saved_leads;
CREATE TABLE mig28_saved_pros AS SELECT * FROM saved_pros;
CREATE TABLE mig28_sessions AS SELECT * FROM sessions;
CREATE TABLE mig28_subscriptions AS SELECT * FROM subscriptions;
CREATE TABLE mig28_transactions AS SELECT * FROM transactions;
CREATE TABLE mig28_twofa_codes AS SELECT * FROM twofa_codes;
CREATE TABLE mig28_booking_payments AS SELECT * FROM booking_payments;
CREATE TABLE mig28_checklist_items AS SELECT * FROM checklist_items;
CREATE TABLE mig28_deadlines AS SELECT * FROM deadlines;
CREATE TABLE mig28_inspection_items AS SELECT * FROM inspection_items;
CREATE TABLE mig28_portal_tokens AS SELECT * FROM portal_tokens;
CREATE TABLE mig28_quick_job_bids AS SELECT * FROM quick_job_bids;
CREATE TABLE mig28_referral_credits AS SELECT * FROM referral_credits;

-- 2) Empty children leaf-first so no row references users (or any parent).
DELETE FROM referral_credits;
DELETE FROM quick_job_bids;
DELETE FROM portal_tokens;
DELETE FROM inspection_items;
DELETE FROM deadlines;
DELETE FROM checklist_items;
DELETE FROM booking_payments;
DELETE FROM twofa_codes;
DELETE FROM transactions;
DELETE FROM subscriptions;
DELETE FROM sessions;
DELETE FROM saved_pros;
DELETE FROM saved_leads;
DELETE FROM reviews;
DELETE FROM reports;
DELETE FROM referrals;
DELETE FROM referral_credit_redemptions;
DELETE FROM referral_codes;
DELETE FROM realtor_profiles;
DELETE FROM realtor_leads;
DELETE FROM quotes;
DELETE FROM quick_jobs;
DELETE FROM projects;
DELETE FROM profile_views;
DELETE FROM profile_photos;
DELETE FROM pro_verifications;
DELETE FROM pro_profiles;
DELETE FROM pro_availability;
DELETE FROM preferred_contractors;
DELETE FROM post_events;
DELETE FROM notifications;
DELETE FROM notification_preferences;
DELETE FROM messages;
DELETE FROM media;
DELETE FROM lead_preferences;
DELETE FROM email_tokens;
DELETE FROM conversations;
DELETE FROM contact_submissions;
DELETE FROM connect_accounts;
DELETE FROM clients;
DELETE FROM charities;
DELETE FROM bookings;
DELETE FROM admin_actions;

-- 3) Swap users. Column order matches the live table exactly
--    (0001 base + auth_provider [0010] + avatar_key, twofa_enabled [0021]).
CREATE TABLE users_new (
  id              TEXT PRIMARY KEY,
  role            TEXT NOT NULL CHECK(role IN ('homeowner','pro','realtor','admin')),
  email           TEXT NOT NULL,
  password_hash   TEXT NOT NULL,
  password_salt   TEXT NOT NULL,
  full_name       TEXT NOT NULL DEFAULT '',
  phone           TEXT,
  address         TEXT,
  lat             REAL,
  lng             REAL,
  status          TEXT NOT NULL DEFAULT 'active'
                    CHECK(status IN ('active','suspended','banned','deactivated')),
  email_verified_at TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at      TEXT,
  auth_provider   TEXT NOT NULL DEFAULT 'password',
  avatar_key      TEXT,
  twofa_enabled   INTEGER NOT NULL DEFAULT 0,
  UNIQUE(email, role)
);
INSERT INTO users_new SELECT * FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
CREATE INDEX IF NOT EXISTS idx_users_role   ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
CREATE INDEX IF NOT EXISTS idx_users_geo    ON users(lat, lng);
CREATE INDEX IF NOT EXISTS idx_users_email  ON users(email);

-- 4) Restore rows parents-first, then drop the parking tables.
INSERT INTO admin_actions SELECT * FROM mig28_admin_actions;
INSERT INTO bookings SELECT * FROM mig28_bookings;
INSERT INTO charities SELECT * FROM mig28_charities;
INSERT INTO clients SELECT * FROM mig28_clients;
INSERT INTO connect_accounts SELECT * FROM mig28_connect_accounts;
INSERT INTO contact_submissions SELECT * FROM mig28_contact_submissions;
INSERT INTO conversations SELECT * FROM mig28_conversations;
INSERT INTO email_tokens SELECT * FROM mig28_email_tokens;
INSERT INTO lead_preferences SELECT * FROM mig28_lead_preferences;
INSERT INTO media SELECT * FROM mig28_media;
INSERT INTO messages SELECT * FROM mig28_messages;
INSERT INTO notification_preferences SELECT * FROM mig28_notification_preferences;
INSERT INTO notifications SELECT * FROM mig28_notifications;
INSERT INTO post_events SELECT * FROM mig28_post_events;
INSERT INTO preferred_contractors SELECT * FROM mig28_preferred_contractors;
INSERT INTO pro_availability SELECT * FROM mig28_pro_availability;
INSERT INTO pro_profiles SELECT * FROM mig28_pro_profiles;
INSERT INTO pro_verifications SELECT * FROM mig28_pro_verifications;
INSERT INTO profile_photos SELECT * FROM mig28_profile_photos;
INSERT INTO profile_views SELECT * FROM mig28_profile_views;
INSERT INTO projects SELECT * FROM mig28_projects;
INSERT INTO quick_jobs SELECT * FROM mig28_quick_jobs;
INSERT INTO quotes SELECT * FROM mig28_quotes;
INSERT INTO realtor_leads SELECT * FROM mig28_realtor_leads;
INSERT INTO realtor_profiles SELECT * FROM mig28_realtor_profiles;
INSERT INTO referral_codes SELECT * FROM mig28_referral_codes;
INSERT INTO referral_credit_redemptions SELECT * FROM mig28_referral_credit_redemptions;
INSERT INTO referrals SELECT * FROM mig28_referrals;
INSERT INTO reports SELECT * FROM mig28_reports;
INSERT INTO reviews SELECT * FROM mig28_reviews;
INSERT INTO saved_leads SELECT * FROM mig28_saved_leads;
INSERT INTO saved_pros SELECT * FROM mig28_saved_pros;
INSERT INTO sessions SELECT * FROM mig28_sessions;
INSERT INTO subscriptions SELECT * FROM mig28_subscriptions;
INSERT INTO transactions SELECT * FROM mig28_transactions;
INSERT INTO twofa_codes SELECT * FROM mig28_twofa_codes;
INSERT INTO booking_payments SELECT * FROM mig28_booking_payments;
INSERT INTO checklist_items SELECT * FROM mig28_checklist_items;
INSERT INTO deadlines SELECT * FROM mig28_deadlines;
INSERT INTO inspection_items SELECT * FROM mig28_inspection_items;
INSERT INTO portal_tokens SELECT * FROM mig28_portal_tokens;
INSERT INTO quick_job_bids SELECT * FROM mig28_quick_job_bids;
INSERT INTO referral_credits SELECT * FROM mig28_referral_credits;
DROP TABLE mig28_admin_actions;
DROP TABLE mig28_bookings;
DROP TABLE mig28_charities;
DROP TABLE mig28_clients;
DROP TABLE mig28_connect_accounts;
DROP TABLE mig28_contact_submissions;
DROP TABLE mig28_conversations;
DROP TABLE mig28_email_tokens;
DROP TABLE mig28_lead_preferences;
DROP TABLE mig28_media;
DROP TABLE mig28_messages;
DROP TABLE mig28_notification_preferences;
DROP TABLE mig28_notifications;
DROP TABLE mig28_post_events;
DROP TABLE mig28_preferred_contractors;
DROP TABLE mig28_pro_availability;
DROP TABLE mig28_pro_profiles;
DROP TABLE mig28_pro_verifications;
DROP TABLE mig28_profile_photos;
DROP TABLE mig28_profile_views;
DROP TABLE mig28_projects;
DROP TABLE mig28_quick_jobs;
DROP TABLE mig28_quotes;
DROP TABLE mig28_realtor_leads;
DROP TABLE mig28_realtor_profiles;
DROP TABLE mig28_referral_codes;
DROP TABLE mig28_referral_credit_redemptions;
DROP TABLE mig28_referrals;
DROP TABLE mig28_reports;
DROP TABLE mig28_reviews;
DROP TABLE mig28_saved_leads;
DROP TABLE mig28_saved_pros;
DROP TABLE mig28_sessions;
DROP TABLE mig28_subscriptions;
DROP TABLE mig28_transactions;
DROP TABLE mig28_twofa_codes;
DROP TABLE mig28_booking_payments;
DROP TABLE mig28_checklist_items;
DROP TABLE mig28_deadlines;
DROP TABLE mig28_inspection_items;
DROP TABLE mig28_portal_tokens;
DROP TABLE mig28_quick_job_bids;
DROP TABLE mig28_referral_credits;

-- 5) Realtor lead capture: when the visitor filling the form is a signed-in user,
--    remember who they are so the realtor can message them back in-app.
ALTER TABLE realtor_leads ADD COLUMN user_id TEXT REFERENCES users(id);
