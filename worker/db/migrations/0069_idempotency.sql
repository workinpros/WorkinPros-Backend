-- 0069: send idempotency (Claude review Step 9 / Q4).
-- The app generates a client_id for every message / proposal it sends and
-- reuses the same id when retrying. The server stores it and treats a
-- repeat (conversation, sender, client_id) as the same send: no duplicate
-- row, no duplicate notification. Rows sent without a client_id (website,
-- older app versions) are untouched — the partial indexes only cover
-- non-NULL ids.
ALTER TABLE messages ADD COLUMN client_id TEXT;
CREATE UNIQUE INDEX uq_messages_client_id
  ON messages(conversation_id, sender_id, client_id)
  WHERE client_id IS NOT NULL;

ALTER TABLE appointment_proposals ADD COLUMN client_id TEXT;
CREATE UNIQUE INDEX uq_proposals_client_id
  ON appointment_proposals(conversation_id, proposed_by, client_id)
  WHERE client_id IS NOT NULL;
