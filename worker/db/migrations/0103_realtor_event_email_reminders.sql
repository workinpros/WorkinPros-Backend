-- Realtor Calendar email reminders (Dec 16 2026): one claim row per
-- (event, reminder setting, event start). The primary key IS the
-- dedupe — INSERT OR IGNORE claims atomically, so overlapping cron
-- runs can never send the same reminder twice. Editing an event's
-- time or reminder makes a new tuple and legitimately reschedules;
-- deleted events simply never select again (no foreign key, matching
-- realtor_events itself, which has none). Additive only.
CREATE TABLE IF NOT EXISTS realtor_event_email_reminders (
  event_id         TEXT NOT NULL,
  reminder_minutes INTEGER NOT NULL,
  starts_at        TEXT NOT NULL,
  claimed_at       TEXT NOT NULL,
  sent_at          TEXT,
  PRIMARY KEY (event_id, reminder_minutes, starts_at)
);
-- The cron scans by start time across all realtors; the owner index
-- from 0092 cannot serve that.
CREATE INDEX IF NOT EXISTS idx_realtor_events_reminder_scan
  ON realtor_events(starts_at) WHERE reminder_minutes IS NOT NULL;
