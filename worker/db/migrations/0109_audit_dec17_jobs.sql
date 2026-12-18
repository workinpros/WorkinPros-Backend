-- p449 (Dec 17 audit): quote decline provenance, auto-close warning stamp,
-- document share-token recovery, reminder re-arm on reschedule.
ALTER TABLE quotes ADD COLUMN declined_kind TEXT;
ALTER TABLE bookings ADD COLUMN auto_close_warned_at TEXT;
ALTER TABLE documents ADD COLUMN public_token_plain TEXT;
CREATE TRIGGER IF NOT EXISTS bookings_reschedule_rearm_reminders
AFTER UPDATE OF scheduled_at ON bookings
WHEN NEW.scheduled_at IS NOT OLD.scheduled_at
BEGIN
  UPDATE bookings SET reminder_day_before_at = NULL, reminder_day_of_at = NULL
  WHERE id = NEW.id;
END;
