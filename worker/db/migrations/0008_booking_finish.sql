-- Two-sided job completion: the pro marks the work finished, then the homeowner
-- confirms. We record the pro's "done" timestamp without expanding the status
-- CHECK constraint (booking stays 'in_progress' until the homeowner confirms).
ALTER TABLE bookings ADD COLUMN pro_marked_done_at TEXT;
