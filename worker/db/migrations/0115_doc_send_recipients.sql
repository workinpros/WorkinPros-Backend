-- 0115 (#69): one row per (pro, outside email address, UTC day) that a
-- branded document was sent to — backs the cap of 50 distinct outside
-- addresses per Pro per day. Does not change documents or any earlier
-- migration.
CREATE TABLE IF NOT EXISTS doc_send_recipients (
  pro_id TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  day TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (pro_id, recipient_email, day)
);

CREATE INDEX IF NOT EXISTS idx_doc_send_recipients_pro_day
  ON doc_send_recipients (pro_id, day);
