-- Local / client-demo accounts only. Password for all: DemoPass123!
-- PBKDF2-HMAC-SHA256, 100000 iterations, 32-byte key (matches worker/auth/password.ts).
-- Do NOT apply to production.

INSERT OR IGNORE INTO users (
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, auth_provider
) VALUES
(
  'demo00000000000000000000000001',
  'homeowner',
  'demo.owner@example.com',
  'a26d76109b088914dfc762770a973c54f1190b6df4ee7a5017f1aabe5d179c4c',
  '0bac976d37090db3031b7ba319072150',
  'Alex Rivera',
  '5085550101',
  '100 Main St, Brockton, MA 02301',
  42.0834,
  -71.0184,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'demo00000000000000000000000002',
  'pro',
  'demo.pro@example.com',
  'a26d76109b088914dfc762770a973c54f1190b6df4ee7a5017f1aabe5d179c4c',
  '0bac976d37090db3031b7ba319072150',
  'Jordan Lee',
  '5085550102',
  '200 Centre St, Brockton, MA 02301',
  42.0861,
  -71.0189,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'demo00000000000000000000000003',
  'realtor',
  'demo.realtor@example.com',
  'a26d76109b088914dfc762770a973c54f1190b6df4ee7a5017f1aabe5d179c4c',
  '0bac976d37090db3031b7ba319072150',
  'Sam Patel',
  '5085550103',
  '50 Belmont St, Brockton, MA 02301',
  42.0799,
  -71.0221,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'demo00000000000000000000000004',
  'admin',
  'demo.admin@example.com',
  'a26d76109b088914dfc762770a973c54f1190b6df4ee7a5017f1aabe5d179c4c',
  '0bac976d37090db3031b7ba319072150',
  'WorkinPros Admin',
  '5085550104',
  NULL,
  NULL,
  NULL,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
);

INSERT OR IGNORE INTO pro_profiles (
  user_id, business_name, categories, service_area_zip, bio, contact, visibility,
  avg_rating, rating_count, verified_status, verified_tier
) VALUES (
  'demo00000000000000000000000002',
  'Brockton Roof Pros',
  '["Roofing","Gutter cleaning","Exterior painting"]',
  '02301',
  'Licensed local roofing and exterior crew serving Brockton and nearby towns.',
  'demo.pro@example.com',
  'live',
  4.9,
  27,
  'approved',
  1
);

INSERT OR IGNORE INTO realtor_profiles (user_id, brokerage, contact, visibility)
VALUES (
  'demo00000000000000000000000003',
  'South Shore Realty',
  'demo.realtor@example.com',
  'live'
);

-- Extra directory pros for a fuller Find a Pro demo
INSERT OR IGNORE INTO users (
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, auth_provider
) VALUES
(
  'demo00000000000000000000000005',
  'pro',
  'demo.plumber@example.com',
  'a26d76109b088914dfc762770a973c54f1190b6df4ee7a5017f1aabe5d179c4c',
  '0bac976d37090db3031b7ba319072150',
  'Chris Nguyen',
  '5085550105',
  '88 Torrey St, Brockton, MA 02301',
  42.0912,
  -71.0315,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'demo00000000000000000000000006',
  'pro',
  'demo.hvac@example.com',
  'a26d76109b088914dfc762770a973c54f1190b6df4ee7a5017f1aabe5d179c4c',
  '0bac976d37090db3031b7ba319072150',
  'Taylor Brooks',
  '5085550106',
  '12 Oak St, Brockton, MA 02301',
  42.0755,
  -71.0102,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
);

INSERT OR IGNORE INTO pro_profiles (
  user_id, business_name, categories, service_area_zip, bio, contact, visibility,
  avg_rating, rating_count, verified_status, verified_tier
) VALUES
(
  'demo00000000000000000000000005',
  'QuickFix Plumbing',
  '["Plumbing","Water heater","Drain cleaning"]',
  '02301',
  'Same-day plumbing for homeowners and property managers.',
  'demo.plumber@example.com',
  'live',
  4.8,
  41,
  'approved',
  1
),
(
  'demo00000000000000000000000006',
  'Coastal Comfort HVAC',
  '["HVAC / AC","Furnace","Thermostat"]',
  '02301',
  'Heating and cooling installs, tune-ups, and emergency service.',
  'demo.hvac@example.com',
  'live',
  4.7,
  19,
  'approved',
  1
);

INSERT OR IGNORE INTO subscriptions (
  id, user_id, plan, status, stripe_customer_id, stripe_subscription_id, current_period_end
) VALUES
(
  'demosub0000000000000000000001',
  'demo00000000000000000000000002',
  'pro_monthly',
  'active',
  'cus_stub',
  'sub_stub_demo02',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+30 days')
),
(
  'demosub0000000000000000000002',
  'demo00000000000000000000000003',
  'realtor_monthly',
  'active',
  'cus_stub',
  'sub_stub_demo03',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+30 days')
),
(
  'demosub0000000000000000000003',
  'demo00000000000000000000000005',
  'pro_monthly',
  'active',
  'cus_stub',
  'sub_stub_demo05',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+30 days')
),
(
  'demosub0000000000000000000004',
  'demo00000000000000000000000006',
  'pro_monthly',
  'active',
  'cus_stub',
  'sub_stub_demo06',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+30 days')
);
