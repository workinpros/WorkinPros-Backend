-- Junk It improvements Phase 2: Junk-It-only pro board preferences
-- (search ZIP + radius + sort). Deliberately separate from pro_profiles:
-- service_radius_mi is shared with Leads and must not move when a pro
-- changes their Junk It search. radius_mi NULL means "Any" distance.
-- lat/lng cache the geocoded search center so the feed does not
-- re-geocode on every load.
CREATE TABLE IF NOT EXISTS junk_it_pro_preferences (
  user_id TEXT PRIMARY KEY,
  search_zip TEXT,
  radius_mi INTEGER,
  sort TEXT NOT NULL DEFAULT 'nearest',
  lat REAL,
  lng REAL,
  updated_at TEXT NOT NULL
);
