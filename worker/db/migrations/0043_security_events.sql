-- Durable security signal log for Admin → Site Health (failed logins, rate limits, bad 2FA).
CREATE TABLE IF NOT EXISTS security_events (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  ip         TEXT,
  email      TEXT,
  user_id    TEXT,
  path       TEXT,
  detail     TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_kind_created ON security_events(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_ip_created ON security_events(ip, created_at DESC);
