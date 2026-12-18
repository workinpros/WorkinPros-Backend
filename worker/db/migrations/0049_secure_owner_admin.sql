-- Retire the previously shipped owner-admin default credential.
--
-- The real owner login is moved to the Cloudflare account email, all credentials
-- are made unusable, and every active/reset/2FA session is revoked. The owner must
-- use /forgot-password?portal=admin to establish a new private password.

-- If there is not already an admin under the real email, move the seeded owner.
UPDATE users
SET email = 'montyvillmix99@gmail.com',
    password_hash = 'RESET_REQUIRED',
    password_salt = 'RESET_REQUIRED',
    status = 'active',
    email_verified_at = NULL,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    deleted_at = NULL
WHERE id = 'admin_workinpro_wpa'
  AND role = 'admin'
  AND NOT EXISTS (
    SELECT 1 FROM users
    WHERE email = 'montyvillmix99@gmail.com'
      AND role = 'admin'
      AND id <> 'admin_workinpro_wpa'
  );

-- If a real-email admin already exists, make that account the owner and retire the
-- seeded duplicate instead of violating UNIQUE(email, role).
INSERT INTO admin_permissions (user_id, title, permissions, is_owner, updated_at)
SELECT id, 'Owner', '[]', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM users
WHERE email = 'montyvillmix99@gmail.com'
  AND role = 'admin'
ORDER BY CASE WHEN id = 'admin_workinpro_wpa' THEN 0 ELSE 1 END DESC
LIMIT 1
ON CONFLICT(user_id) DO UPDATE SET
  title = 'Owner',
  permissions = '[]',
  is_owner = 1,
  updated_at = excluded.updated_at;

UPDATE users
SET password_hash = 'RESET_REQUIRED',
    password_salt = 'RESET_REQUIRED',
    status = 'active',
    email_verified_at = NULL,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    deleted_at = NULL
WHERE email = 'montyvillmix99@gmail.com'
  AND role = 'admin';

UPDATE users
SET status = 'deactivated',
    password_hash = 'RETIRED_DEFAULT_ADMIN',
    password_salt = 'RETIRED_DEFAULT_ADMIN',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE id = 'admin_workinpro_wpa'
  AND email <> 'montyvillmix99@gmail.com';

DELETE FROM admin_permissions
WHERE user_id = 'admin_workinpro_wpa'
  AND EXISTS (
    SELECT 1 FROM users
    WHERE email = 'montyvillmix99@gmail.com'
      AND role = 'admin'
      AND id <> 'admin_workinpro_wpa'
  );

DELETE FROM sessions
WHERE user_id IN (
  SELECT id FROM users
  WHERE (email = 'montyvillmix99@gmail.com' AND role = 'admin')
     OR id = 'admin_workinpro_wpa'
);

DELETE FROM email_tokens
WHERE user_id IN (
  SELECT id FROM users
  WHERE (email = 'montyvillmix99@gmail.com' AND role = 'admin')
     OR id = 'admin_workinpro_wpa'
);

DELETE FROM twofa_codes
WHERE user_id IN (
  SELECT id FROM users
  WHERE (email = 'montyvillmix99@gmail.com' AND role = 'admin')
     OR id = 'admin_workinpro_wpa'
);
