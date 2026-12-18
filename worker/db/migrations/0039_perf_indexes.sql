-- P3: indexes for cron cleanup, job reminders, directory, and lead feeds.
-- Safe / idempotent.

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_bookings_scheduled
  ON bookings(scheduled_at)
  WHERE scheduled_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bookings_status_scheduled
  ON bookings(status, scheduled_at);

CREATE INDEX IF NOT EXISTS idx_projects_status_created
  ON projects(status, created_at);

CREATE INDEX IF NOT EXISTS idx_pro_profiles_visibility
  ON pro_profiles(visibility);

CREATE INDEX IF NOT EXISTS idx_deadlines_due_remind
  ON deadlines(due_at, reminded_at);
