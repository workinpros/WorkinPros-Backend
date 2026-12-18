-- Inquiries the realtor has answered in the Inbox leave the
-- New inquiries list; the conversation stays in Messages.
ALTER TABLE realtor_leads ADD COLUMN responded_at TEXT;
