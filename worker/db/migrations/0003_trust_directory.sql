-- 0003_trust_directory.sql — Two-way reviews (module 7), pro gallery (11),
-- realtor leads + profile insights (12).

-- Double-blind reviews. One row per (booking, direction).
CREATE TABLE IF NOT EXISTS reviews (
  id           TEXT PRIMARY KEY,
  booking_id   TEXT NOT NULL REFERENCES bookings(id),
  author_id    TEXT NOT NULL REFERENCES users(id),
  target_id    TEXT NOT NULL REFERENCES users(id),
  direction    TEXT NOT NULL CHECK(direction IN ('hw_to_pro','pro_to_hw')),
  rating       INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  comment      TEXT,
  is_published INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  published_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reviews_booking_dir ON reviews(booking_id, direction);
CREATE INDEX IF NOT EXISTS idx_reviews_target ON reviews(target_id, is_published);
CREATE INDEX IF NOT EXISTS idx_reviews_booking ON reviews(booking_id);

-- Pro past-work gallery (extends pro_profiles).
CREATE TABLE IF NOT EXISTS profile_photos (
  id        TEXT PRIMARY KEY,
  pro_id    TEXT NOT NULL REFERENCES users(id),
  key       TEXT NOT NULL,
  caption   TEXT,
  sort      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_profile_photos_pro ON profile_photos(pro_id, sort);

-- Realtor lead-capture submissions (module 12).
CREATE TABLE IF NOT EXISTS realtor_leads (
  id         TEXT PRIMARY KEY,
  realtor_id TEXT NOT NULL REFERENCES users(id),
  name       TEXT NOT NULL,
  contact    TEXT NOT NULL,
  intent     TEXT NOT NULL CHECK(intent IN ('buying','selling','both','exploring')),
  message    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_realtor_leads_realtor ON realtor_leads(realtor_id, created_at);

-- Profile view counter (insights). One row per view; dedup is best-effort via ip hash + day.
CREATE TABLE IF NOT EXISTS profile_views (
  id              TEXT PRIMARY KEY,
  profile_user_id TEXT NOT NULL REFERENCES users(id),
  viewer_ip_hash  TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_profile_views_user ON profile_views(profile_user_id);
