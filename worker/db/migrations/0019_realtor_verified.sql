-- 0019_realtor_verified.sql — Public "verified" badge for realtors.
-- Denormalized from an approved realtor verification (mirrors pro_profiles.verified_status),
-- so the public profile + Find-a-Pro directory can show the badge without a join.
-- Set to 'pending' on submit and 'approved'/'denied' when an admin reviews it.
ALTER TABLE realtor_profiles ADD COLUMN verified_status TEXT NOT NULL DEFAULT 'none';
