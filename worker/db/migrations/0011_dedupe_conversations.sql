-- Collapse duplicate 1:1 chat threads: keep one canonical conversation per
-- participant pair, move all messages onto it, drop the rest, then enforce
-- uniqueness so duplicates can never be created again.

-- 1) Repoint every message to the earliest (canonical) conversation for its pair.
UPDATE messages SET conversation_id = (
  SELECT canon.id
  FROM conversations dup
  JOIN conversations canon
    ON canon.participant_a = dup.participant_a
   AND canon.participant_b = dup.participant_b
  WHERE dup.id = messages.conversation_id
  ORDER BY canon.created_at ASC, canon.id ASC
  LIMIT 1
);

-- 2) Delete the non-canonical (later) conversations for each pair.
DELETE FROM conversations WHERE EXISTS (
  SELECT 1 FROM conversations c2
  WHERE c2.participant_a = conversations.participant_a
    AND c2.participant_b = conversations.participant_b
    AND (c2.created_at < conversations.created_at
         OR (c2.created_at = conversations.created_at AND c2.id < conversations.id))
);

-- 3) Recompute last_message_at for the surviving threads.
UPDATE conversations SET last_message_at = (
  SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = conversations.id
) WHERE EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id);

-- 4) One thread per pair, forever.
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_pair ON conversations(participant_a, participant_b);
