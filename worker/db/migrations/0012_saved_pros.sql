-- Homeowners bookmarking pros ("Saved Pros"). One row per (homeowner, pro).
CREATE TABLE IF NOT EXISTS saved_pros (
  homeowner_id TEXT NOT NULL REFERENCES users(id),
  pro_id       TEXT NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (homeowner_id, pro_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_pros_homeowner ON saved_pros(homeowner_id, created_at);
