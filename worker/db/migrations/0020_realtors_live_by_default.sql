-- 0020_realtors_live_by_default.sql — Realtors should be discoverable in Find-a-Pro by default,
-- like pros (whose profiles default to 'live'). Realtor profiles historically defaulted to 'hidden',
-- so no realtor ever appeared in the directory. Publish existing realtor profiles; new ones are
-- created 'live' in createUser(). Realtors can still hide themselves from the visibility toggle.
UPDATE realtor_profiles SET visibility = 'live' WHERE visibility = 'hidden';
