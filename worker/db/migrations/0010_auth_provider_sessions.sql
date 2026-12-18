-- Track how each account authenticates (for the Connected Accounts settings) and
-- capture device/IP on each session (for the Active Sessions settings).
ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'password';
ALTER TABLE sessions ADD COLUMN user_agent TEXT;
ALTER TABLE sessions ADD COLUMN ip TEXT;
