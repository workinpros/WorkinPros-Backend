-- Realtor personal calendar: the realtor's own appointments, meetings, and
-- property showings. Private to the realtor who owns them. Buy & Sell
-- deadlines are NOT stored here — the calendar reads them from `deadlines`.
CREATE TABLE IF NOT EXISTS realtor_events (
  id               TEXT PRIMARY KEY,
  realtor_id       TEXT NOT NULL,
  title            TEXT NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'appointment',
  starts_at        TEXT NOT NULL,
  ends_at          TEXT,
  notes            TEXT,
  reminder_minutes INTEGER,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_realtor_events_owner ON realtor_events(realtor_id, starts_at);
