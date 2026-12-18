-- Phase 2 (Nov 23): one-shot reminder marker for accepted consults.
ALTER TABLE realtor_consult_requests ADD COLUMN reminder_sent_at TEXT;
