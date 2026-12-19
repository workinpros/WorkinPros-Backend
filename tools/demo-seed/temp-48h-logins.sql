-- 48-hour temporary client demo logins. Password for all: TempPass48!
-- Auto-removed by hourly cron (purgeExpiredTempLogins) and on login if expired.
-- Expires ~48 hours from seed time (set below).

INSERT OR REPLACE INTO users (
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, auth_provider
) VALUES
(
  'temp48owner000000000000000001',
  'homeowner',
  'temp.owner@workinpros.demo',
  '9259ac54a33a155319cda10077af0e7dc89edf1915757a8a65bd2a84759945b9',
  '9fdaa8ae9b3ff8a4c634f4bc9b15cc23',
  'Temp Owner',
  '5085554801',
  '10 Temp St, Brockton, MA 02301',
  42.0834,
  -71.0184,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'temp48pro00000000000000000001',
  'pro',
  'temp.pro@workinpros.demo',
  '9259ac54a33a155319cda10077af0e7dc89edf1915757a8a65bd2a84759945b9',
  '9fdaa8ae9b3ff8a4c634f4bc9b15cc23',
  'Temp Pro',
  '5085554802',
  '20 Temp Ave, Brockton, MA 02301',
  42.0861,
  -71.0189,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'temp48realtor0000000000000001',
  'realtor',
  'temp.realtor@workinpros.demo',
  '9259ac54a33a155319cda10077af0e7dc89edf1915757a8a65bd2a84759945b9',
  '9fdaa8ae9b3ff8a4c634f4bc9b15cc23',
  'Temp Realtor',
  '5085554803',
  '30 Temp Blvd, Brockton, MA 02301',
  42.0799,
  -71.0221,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
);

INSERT OR IGNORE INTO pro_profiles (
  user_id, business_name, categories, service_area_zip, bio, contact, visibility,
  avg_rating, rating_count, verified_status, verified_tier
) VALUES (
  'temp48pro00000000000000000001',
  'Temp Demo Pros',
  '["Roofing","Plumbing","Handyman"]',
  '02301',
  'Temporary 48-hour demo pro account.',
  '{"phone":"(508) 555-4802","email":"temp.pro@workinpros.demo","website":""}',
  'live',
  4.8,
  5,
  'approved',
  1
);

INSERT OR IGNORE INTO realtor_profiles (user_id, brokerage, contact, visibility, verified_status)
VALUES (
  'temp48realtor0000000000000001',
  'Temp Demo Realty',
  'temp.realtor@workinpros.demo',
  'live',
  'approved'
);

INSERT OR IGNORE INTO subscriptions (
  id, user_id, plan, status, stripe_customer_id, stripe_subscription_id, current_period_end
) VALUES
(
  'tempsub0000000000000000000001',
  'temp48pro00000000000000000001',
  'pro_monthly',
  'active',
  'cus_stub',
  'sub_stub_temp48pro',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+30 days')
),
(
  'tempsub0000000000000000000002',
  'temp48realtor0000000000000001',
  'realtor_monthly',
  'active',
  'cus_stub',
  'sub_stub_temp48realtor',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+30 days')
);

-- Expiry = now + 48 hours (SQLite datetime)
DELETE FROM temp_logins WHERE user_id IN (
  'temp48owner000000000000000001',
  'temp48pro00000000000000000001',
  'temp48realtor0000000000000001'
);

INSERT INTO temp_logins (user_id, label, expires_at) VALUES
(
  'temp48owner000000000000000001',
  'temp-homeowner',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+48 hours')
),
(
  'temp48pro00000000000000000001',
  'temp-pro',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+48 hours')
),
(
  'temp48realtor0000000000000001',
  'temp-realtor',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+48 hours')
);
