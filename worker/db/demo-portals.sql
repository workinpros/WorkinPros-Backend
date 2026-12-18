-- Demo portal logins (homeowner / pro / realtor). Password for all: DemoLogin2026!
-- Safe to re-run. Apply with: npm run db:seed:portals

INSERT OR REPLACE INTO users (
  id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng,
  status, email_verified_at, auth_provider
) VALUES
(
  'demoportalowner000000000000001',
  'homeowner',
  'owner@workinpros.demo',
  '587fae2be769e0d9a55074fa846b4de07190681f19e3dfcb5e4a47c178089b0d',
  '06db388dfeaeac2111a793f1bc9b2601',
  'Demo Owner',
  '5085550201',
  '100 Main St, Brockton, MA 02301',
  42.0834,
  -71.0184,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'demoportalpro00000000000000001',
  'pro',
  'pro@workinpros.demo',
  '587fae2be769e0d9a55074fa846b4de07190681f19e3dfcb5e4a47c178089b0d',
  '06db388dfeaeac2111a793f1bc9b2601',
  'Demo Pro',
  '5085550202',
  '200 Centre St, Brockton, MA 02301',
  42.0861,
  -71.0189,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
),
(
  'demoportalrealtor0000000000001',
  'realtor',
  'realtor@workinpros.demo',
  '587fae2be769e0d9a55074fa846b4de07190681f19e3dfcb5e4a47c178089b0d',
  '06db388dfeaeac2111a793f1bc9b2601',
  'Demo Realtor',
  '5085550203',
  '50 Belmont St, Brockton, MA 02301',
  42.0799,
  -71.0221,
  'active',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  'password'
);

INSERT OR REPLACE INTO pro_profiles (
  user_id, business_name, categories, service_area_zip, bio, contact, visibility,
  avg_rating, rating_count, verified_status, verified_tier
) VALUES (
  'demoportalpro00000000000000001',
  'WorkinPros Demo Pros',
  '["Roofing","Plumbing","Handyman","Painting"]',
  '02301',
  'Demo pro account for client walkthroughs.',
  '{"phone":"(508) 555-0202","email":"pro@workinpros.demo","website":""}',
  'live',
  4.9,
  12,
  'approved',
  1
);

INSERT OR REPLACE INTO realtor_profiles (
  user_id, brokerage, contact, visibility, verified_status, specialties, areas_served
) VALUES (
  'demoportalrealtor0000000000001',
  'WorkinPros Demo Realty',
  'realtor@workinpros.demo',
  'live',
  'approved',
  '["Buyer agent","Seller agent"]',
  '["Brockton","South Shore"]'
);

INSERT OR REPLACE INTO subscriptions (
  id, user_id, plan, status, stripe_customer_id, stripe_subscription_id, current_period_end
) VALUES
(
  'demoportalsubpro00000000000001',
  'demoportalpro00000000000000001',
  'pro_monthly',
  'active',
  'cus_demo_pro',
  'sub_demo_pro',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+365 days')
),
(
  'demoportalsubrealtor0000000001',
  'demoportalrealtor0000000000001',
  'realtor_monthly',
  'active',
  'cus_demo_realtor',
  'sub_demo_realtor',
  strftime('%Y-%m-%dT%H:%M:%fZ','now', '+365 days')
);
