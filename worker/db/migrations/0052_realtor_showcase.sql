-- 0052_realtor_showcase.sql — Manual property listings, portfolio photos,
-- saved realtors, consult availability / requests (no MLS).

CREATE TABLE IF NOT EXISTS realtor_listings (
  id           TEXT PRIMARY KEY,
  realtor_id   TEXT NOT NULL REFERENCES users(id),
  title        TEXT NOT NULL,
  subtitle     TEXT,
  price_label  TEXT,
  beds         REAL,
  baths        REAL,
  sqft         INTEGER,
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK(status IN ('active','pending','sold','hidden')),
  blurb        TEXT,
  cover_key    TEXT,
  sort         INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_realtor_listings_realtor
  ON realtor_listings(realtor_id, sort, created_at);

CREATE TABLE IF NOT EXISTS realtor_listing_photos (
  id         TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES realtor_listings(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  caption    TEXT,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_realtor_listing_photos_listing
  ON realtor_listing_photos(listing_id, sort);

CREATE TABLE IF NOT EXISTS realtor_photos (
  id         TEXT PRIMARY KEY,
  realtor_id TEXT NOT NULL REFERENCES users(id),
  key        TEXT NOT NULL,
  caption    TEXT,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_realtor_photos_realtor
  ON realtor_photos(realtor_id, sort, created_at);

CREATE TABLE IF NOT EXISTS saved_realtors (
  homeowner_id TEXT NOT NULL REFERENCES users(id),
  realtor_id   TEXT NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (homeowner_id, realtor_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_realtors_homeowner
  ON saved_realtors(homeowner_id, created_at);

CREATE TABLE IF NOT EXISTS realtor_availability (
  realtor_id TEXT PRIMARY KEY REFERENCES users(id),
  slots      TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS realtor_consult_requests (
  id            TEXT PRIMARY KEY,
  realtor_id    TEXT NOT NULL REFERENCES users(id),
  homeowner_id  TEXT NOT NULL REFERENCES users(id),
  requested_at  TEXT NOT NULL,
  note          TEXT,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK(status IN ('pending','accepted','declined','cancelled')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_realtor_consults_realtor
  ON realtor_consult_requests(realtor_id, status, requested_at);
CREATE INDEX IF NOT EXISTS idx_realtor_consults_homeowner
  ON realtor_consult_requests(homeowner_id, created_at);
