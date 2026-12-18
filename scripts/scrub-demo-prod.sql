-- Production scrub: deactivate seeded demo / temp accounts with known passwords.
-- Does NOT touch personal admins (e.g. rocco@workinpros.demo).
-- Safe to re-run.

UPDATE users
SET status = 'deactivated', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE deleted_at IS NULL
  AND status = 'active'
  AND (
    email IN (
      'admin@workinpros.demo',
      'owner@workinpros.demo',
      'pro@workinpros.demo',
      'realtor@workinpros.demo',
      'demo.admin@example.com',
      'temp.owner@workinpros.demo',
      'temp.pro@workinpros.demo',
      'temp.realtor@workinpros.demo',
      'temp.admin@workinpros.demo'
    )
    OR id IN (SELECT user_id FROM temp_logins)
  );

DELETE FROM sessions
WHERE user_id IN (
  SELECT id FROM users WHERE email IN (
    'admin@workinpros.demo',
    'owner@workinpros.demo',
    'pro@workinpros.demo',
    'realtor@workinpros.demo',
    'demo.admin@example.com',
    'temp.owner@workinpros.demo',
    'temp.pro@workinpros.demo',
    'temp.realtor@workinpros.demo',
    'temp.admin@workinpros.demo'
  )
  OR id IN (SELECT user_id FROM temp_logins)
);

DELETE FROM temp_logins;
