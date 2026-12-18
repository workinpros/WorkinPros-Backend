-- Create the owner-admin as recovery-only. The deliberately invalid password hash
-- prevents a fresh database from shipping with a shared/default credential.
-- Use the admin "Forgot password" flow to establish the first real password.

INSERT INTO users (
  id,
  role,
  email,
  password_hash,
  password_salt,
  full_name,
  status,
  email_verified_at,
  auth_provider,
  created_at,
  updated_at,
  deleted_at
)
VALUES (
  'admin_workinpro_wpa',
  'admin',
  'montyvillmix99@gmail.com',
  'RESET_REQUIRED',
  'RESET_REQUIRED',
  'WorkinPros Admin',
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  NULL
)
ON CONFLICT(email, role) DO UPDATE SET
  password_hash = excluded.password_hash,
  password_salt = excluded.password_salt,
  full_name = CASE WHEN users.full_name = '' THEN excluded.full_name ELSE users.full_name END,
  status = 'active',
  email_verified_at = COALESCE(users.email_verified_at, excluded.email_verified_at),
  auth_provider = 'password',
  updated_at = excluded.updated_at,
  deleted_at = NULL;

INSERT INTO admin_permissions (user_id, title, permissions, is_owner, updated_at)
SELECT id, 'Owner', '[]', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM users
WHERE email = 'montyvillmix99@gmail.com'
  AND role = 'admin'
ON CONFLICT(user_id) DO UPDATE SET
  title = 'Owner',
  permissions = '[]',
  is_owner = 1,
  updated_at = excluded.updated_at;
