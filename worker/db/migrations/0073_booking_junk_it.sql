-- Phase 4 of Junk It bidding: an accepted Junk It request becomes a real
-- booking, so scheduling (appointment proposals), the two-sided completion
-- flow, and reviews work on Junk It jobs exactly like quote and quick-job
-- bookings. SQLite cannot widen a CHECK in place, so the table is rebuilt
-- with the live column set (0002 base + pro_marked_done_at [0008] +
-- reminder stamps [0038]) plus a junk_it_id link column, mirroring
-- quick_job_id. Existing rows keep junk_it_id NULL.
-- Four tables hold a foreign key to bookings (reviews, booking_payments,
-- payment_claims, appointment_proposals), so their rows are parked and
-- restored around the swap, the same pattern migration 0028 used for
-- users. The two appointment triggers from 0066 read/write bookings, so
-- they are dropped before the swap and recreated verbatim after it.
DROP TRIGGER IF EXISTS trg_appointment_accept_before;
DROP TRIGGER IF EXISTS trg_appointment_accept_after;
CREATE TABLE reviews_park_0073 AS SELECT * FROM reviews;
CREATE TABLE booking_payments_park_0073 AS SELECT * FROM booking_payments;
CREATE TABLE payment_claims_park_0073 AS SELECT * FROM payment_claims;
CREATE TABLE appointment_proposals_park_0073 AS SELECT * FROM appointment_proposals;
DELETE FROM reviews;
DELETE FROM booking_payments;
DELETE FROM payment_claims;
DELETE FROM appointment_proposals;
CREATE TABLE bookings_new (
  id            TEXT PRIMARY KEY,
  source_type   TEXT NOT NULL CHECK(source_type IN ('quote','quick_job','junk_it')),
  source_id     TEXT NOT NULL,
  project_id    TEXT,
  quick_job_id  TEXT,
  homeowner_id  TEXT NOT NULL REFERENCES users(id),
  pro_id        TEXT NOT NULL REFERENCES users(id),
  amount_cents  INTEGER,
  scheduled_at  TEXT,
  status        TEXT NOT NULL DEFAULT 'confirmed'
                  CHECK(status IN ('confirmed','in_progress','completed','cancelled')),
  completed_at  TEXT,
  cancel_reason TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  pro_marked_done_at TEXT,
  reminder_day_before_at TEXT,
  reminder_day_of_at TEXT,
  junk_it_id    TEXT
);
INSERT INTO bookings_new (id, source_type, source_id, project_id, quick_job_id, homeowner_id, pro_id, amount_cents, scheduled_at, status, completed_at, cancel_reason, created_at, updated_at, pro_marked_done_at, reminder_day_before_at, reminder_day_of_at)
SELECT id, source_type, source_id, project_id, quick_job_id, homeowner_id, pro_id, amount_cents, scheduled_at, status, completed_at, cancel_reason, created_at, updated_at, pro_marked_done_at, reminder_day_before_at, reminder_day_of_at FROM bookings;
DROP TABLE bookings;
ALTER TABLE bookings_new RENAME TO bookings;
CREATE INDEX idx_bookings_hw  ON bookings(homeowner_id);
CREATE INDEX idx_bookings_pro ON bookings(pro_id);
CREATE INDEX idx_bookings_status ON bookings(status);
CREATE INDEX idx_bookings_scheduled ON bookings(scheduled_at) WHERE scheduled_at IS NOT NULL;
CREATE INDEX idx_bookings_status_scheduled ON bookings(status, scheduled_at);
CREATE INDEX idx_bookings_pro_status ON bookings(pro_id, status);
CREATE INDEX idx_bookings_junk_it ON bookings(junk_it_id) WHERE junk_it_id IS NOT NULL;
INSERT INTO reviews SELECT * FROM reviews_park_0073;
INSERT INTO booking_payments SELECT * FROM booking_payments_park_0073;
INSERT INTO payment_claims SELECT * FROM payment_claims_park_0073;
INSERT INTO appointment_proposals SELECT * FROM appointment_proposals_park_0073;
DROP TABLE reviews_park_0073;
DROP TABLE booking_payments_park_0073;
DROP TABLE payment_claims_park_0073;
DROP TABLE appointment_proposals_park_0073;
CREATE TRIGGER trg_appointment_accept_before
BEFORE UPDATE OF status ON appointment_proposals
WHEN NEW.status = 'accepted' AND OLD.status = 'pending'
BEGIN
  SELECT RAISE(ABORT, 'Appointment has no booking')
  WHERE NEW.booking_id IS NULL;

  SELECT RAISE(ABORT, 'Booking is not active')
  WHERE NOT EXISTS (
    SELECT 1 FROM bookings
    WHERE id = NEW.booking_id
      AND status IN ('confirmed', 'in_progress')
      AND (
        (homeowner_id = NEW.proposed_by AND pro_id = NEW.proposed_to)
        OR
        (homeowner_id = NEW.proposed_to AND pro_id = NEW.proposed_by)
      )
  );

  SELECT RAISE(ABORT, 'Newer appointment already accepted')
  WHERE EXISTS (
    SELECT 1 FROM appointment_proposals
    WHERE booking_id = NEW.booking_id
      AND status = 'accepted'
      AND created_at > NEW.created_at
  );

  UPDATE appointment_proposals
  SET status = 'superseded'
  WHERE booking_id = NEW.booking_id
    AND status = 'accepted';
END;
CREATE TRIGGER trg_appointment_accept_after
AFTER UPDATE OF status ON appointment_proposals
WHEN NEW.status = 'accepted' AND OLD.status = 'pending'
BEGIN
  UPDATE bookings
  SET scheduled_at = NEW.starts_at
  WHERE id = NEW.booking_id;

  UPDATE appointment_proposals
  SET status = 'superseded'
  WHERE booking_id = NEW.booking_id
    AND id != NEW.id
    AND status = 'pending';
END;
