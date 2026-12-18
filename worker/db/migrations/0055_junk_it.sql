-- 0055_junk_it.sql — Mobile-only Junk It marketplace (photo-first junk removal).
-- Status is stored and mutated server-side (including 30-day expiry). Do not treat
-- UI hiding as expiration.

CREATE TABLE IF NOT EXISTS junk_it_requests (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL REFERENCES users(id),
  pro_id        TEXT REFERENCES users(id),
  status        TEXT NOT NULL DEFAULT 'active'
                  CHECK(status IN ('active','accepted','expired','cancelled','completed')),
  description   TEXT NOT NULL DEFAULT '',
  photo_keys    TEXT NOT NULL DEFAULT '[]',
  address       TEXT,
  lat           REAL,
  lng           REAL,
  access        TEXT,
  stairs        INTEGER NOT NULL DEFAULT 0,
  heavy         INTEGER NOT NULL DEFAULT 0,
  quantity      TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at    TEXT NOT NULL,
  accepted_at   TEXT,
  completed_at  TEXT,
  cancelled_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_junk_it_status_expires ON junk_it_requests(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_junk_it_owner ON junk_it_requests(owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_junk_it_pro ON junk_it_requests(pro_id, accepted_at);
CREATE INDEX IF NOT EXISTS idx_junk_it_geo ON junk_it_requests(lat, lng);
CREATE INDEX IF NOT EXISTS idx_junk_it_available ON junk_it_requests(status, lat, lng, created_at);
