-- Persist SPA funnel events for Admin → Analytics (Workers Logs alone are not queryable).
CREATE TABLE IF NOT EXISTS analytics_events (
  id         TEXT PRIMARY KEY,
  event      TEXT NOT NULL,
  path       TEXT,
  role       TEXT,
  plan       TEXT,
  category   TEXT,
  props_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_analytics_events_created ON analytics_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_analytics_events_event_created ON analytics_events(event, created_at DESC);
