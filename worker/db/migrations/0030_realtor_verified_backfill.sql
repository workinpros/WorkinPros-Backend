-- 0030_realtor_verified_backfill.sql — Heal realtor_profiles.verified_status from the
-- source of truth. The column was added (0019) with DEFAULT 'none' and is maintained by the
-- admin approve/deny routes — but approvals that happened before that wiring (or that missed
-- the denormalization for any reason) left verified realtors invisible in the public
-- directory, which now lists ONLY verified realtors.

UPDATE realtor_profiles SET verified_status = 'approved'
WHERE verified_status != 'approved'
  AND user_id IN (
    SELECT v.user_id FROM pro_verifications v
    JOIN users u ON u.id = v.user_id AND u.role = 'realtor'
    WHERE v.status = 'approved'
  );

UPDATE realtor_profiles SET verified_status = 'denied'
WHERE verified_status NOT IN ('approved', 'denied')
  AND user_id IN (
    SELECT v.user_id FROM pro_verifications v
    JOIN users u ON u.id = v.user_id AND u.role = 'realtor'
    WHERE v.status = 'denied'
  );
