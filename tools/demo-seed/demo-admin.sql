-- Demo admin for /admin-login. Password: AdminDemo2026!
-- Safe to re-run (upserts by id). Prefer remote only when you need a working admin.

INSERT OR REPLACE INTO users (
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, auth_provider
) VALUES (
  'demoadmin000000000000000000001',
  'admin',
  'admin@workinpros.demo',
  '45c28fb9eb4db6b2626db9d459aec644351b50e644235120319af708b302bd93',
  'b61e90668dfac5b6b497418313078157',
  'WorkinPros Admin',
  NULL,
  NULL,
  NULL,
  NULL,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
);
