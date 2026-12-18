-- Point the seeded owner admin at info@workinpros.com.
-- Credential hashes, salts, sessions, two-factor, and every other account stay as they are.
-- If another admin already uses this email, this changes nothing.
-- An unusable RESET_REQUIRED credential is replaced through the existing admin
-- recovery flow, which stores a fresh hash after the normal strength checks.

UPDATE users
SET email = 'info@workinpros.com',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE id = 'admin_workinpro_wpa'
  AND role = 'admin'
  AND status = 'active'
  AND deleted_at IS NULL
  AND lower(email) <> 'info@workinpros.com'
  AND NOT EXISTS (
    SELECT 1 FROM users existing
    WHERE existing.role = 'admin'
      AND lower(existing.email) = 'info@workinpros.com'
      AND existing.id <> 'admin_workinpro_wpa'
  );
