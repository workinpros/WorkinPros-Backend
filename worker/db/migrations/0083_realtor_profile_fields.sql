-- Realtor profile completeness (Phase 3, Nov 23): a real cover photo
-- (same pattern as the pro banner, migration 0036) and structured
-- public contact fields. Decision 2: the contact a realtor enters
-- here is PUBLIC and clickable; account email/phone are never shown.
ALTER TABLE realtor_profiles ADD COLUMN banner_key TEXT;
ALTER TABLE realtor_profiles ADD COLUMN website TEXT;
ALTER TABLE realtor_profiles ADD COLUMN public_email TEXT;
ALTER TABLE realtor_profiles ADD COLUMN public_phone TEXT;
ALTER TABLE realtor_profiles ADD COLUMN show_phone INTEGER NOT NULL DEFAULT 1;
