-- 0004_messaging.sql — 1:1 messaging (module 8) + notification preferences (module 9).
-- The notifications table itself was created in 0002; this adds the preferences matrix.

CREATE TABLE IF NOT EXISTS conversations (
  id             TEXT PRIMARY KEY,
  participant_a  TEXT NOT NULL REFERENCES users(id),   -- lower id (canonical ordering)
  participant_b  TEXT NOT NULL REFERENCES users(id),   -- higher id
  project_id     TEXT,
  booking_id     TEXT,
  last_message_at TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_conv_a ON conversations(participant_a, last_message_at);
CREATE INDEX IF NOT EXISTS idx_conv_b ON conversations(participant_b, last_message_at);
-- One thread per participant pair + context.
CREATE UNIQUE INDEX IF NOT EXISTS uq_conv_pair_ctx
  ON conversations(participant_a, participant_b, IFNULL(project_id,''), IFNULL(booking_id,''));

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  sender_id       TEXT NOT NULL REFERENCES users(id),
  body            TEXT NOT NULL DEFAULT '',
  attachment_key  TEXT,
  attachment_mime TEXT,
  attachment_name TEXT,
  read_at         TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_unread ON messages(conversation_id, read_at);

-- Per-user channel preferences. matrix = JSON { event_type: {in_app,email,sms} }.
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id    TEXT PRIMARY KEY REFERENCES users(id),
  matrix     TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
