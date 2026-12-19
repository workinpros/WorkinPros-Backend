-- 0114 (#189): remember that a realtor's visibility was an explicit
-- choice (the live/hidden toggle, or a save carrying visibility), so
-- the profile-completion auto-live flip never overrides it later.
ALTER TABLE realtor_profiles ADD COLUMN visibility_chosen_at TEXT;
