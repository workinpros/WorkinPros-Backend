-- 0031_profile_rows_backfill.sql — Every pro/realtor account must have its role-profile row.
-- Accounts missing one (partial signup writes) were invisible in the directories, loaded an
-- empty settings form, and their profile saves silently updated zero rows. The /me profile
-- routes now self-heal, and this backfills everyone already affected.

INSERT OR IGNORE INTO realtor_profiles (user_id, visibility)
SELECT id, 'live' FROM users WHERE role = 'realtor';

INSERT OR IGNORE INTO pro_profiles (user_id)
SELECT id FROM users WHERE role = 'pro';
