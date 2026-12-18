-- Launch: service questionnaires, AI summary cache, booking reminder tracking.

ALTER TABLE projects ADD COLUMN questionnaire_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE projects ADD COLUMN ai_summary TEXT;
ALTER TABLE projects ADD COLUMN ai_summary_status TEXT NOT NULL DEFAULT 'none'
  CHECK (ai_summary_status IN ('none','pending','ready','failed'));

ALTER TABLE bookings ADD COLUMN reminder_day_before_at TEXT;
ALTER TABLE bookings ADD COLUMN reminder_day_of_at TEXT;
