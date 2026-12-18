-- Appointment proposals made inside WorkinPros Messages.
-- Creating this file does not apply the migration.

CREATE TABLE appointment_proposals (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  booking_id TEXT REFERENCES bookings(id),
  proposed_by TEXT NOT NULL REFERENCES users(id),
  proposed_to TEXT NOT NULL REFERENCES users(id),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending', 'accepted', 'declined', 'superseded')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  responded_at TEXT
);

CREATE INDEX idx_appointment_proposals_conversation
  ON appointment_proposals(conversation_id, created_at);

CREATE INDEX idx_appointment_proposals_booking
  ON appointment_proposals(booking_id, status);

-- Only one accepted proposal may exist per booking.
CREATE UNIQUE INDEX idx_appointment_one_accepted_per_booking
  ON appointment_proposals(booking_id)
  WHERE status = 'accepted' AND booking_id IS NOT NULL;


-- Atomically replace the previously accepted appointment.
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
