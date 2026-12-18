-- Release blocker fix: 0042 introduced deny-by-default admin_permissions with no seed.
-- Without a row, every elevated admin API returns 403 — including for the sole bootstrap admin.
--
-- 1) Promote the earliest active admin to owner when no owner exists yet.
-- 2) Grant full staff perms to any other pre-existing admin still missing a row
--    (preserves pre-0042 "all admins are full admins" until the owner re-scopes).

INSERT INTO admin_permissions (user_id, title, permissions, is_owner)
SELECT u.id, 'Owner', '[]', 1
FROM users u
WHERE u.role = 'admin'
  AND u.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM admin_permissions WHERE is_owner = 1)
ORDER BY u.created_at ASC
LIMIT 1;

INSERT INTO admin_permissions (user_id, title, permissions, is_owner)
SELECT u.id,
       'Admin',
       '["api_keys","users","verifications","reports","subscriptions","plan_prices","site_settings","services","search","admins","credentials"]',
       0
FROM users u
WHERE u.role = 'admin'
  AND u.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM admin_permissions ap WHERE ap.user_id = u.id);
