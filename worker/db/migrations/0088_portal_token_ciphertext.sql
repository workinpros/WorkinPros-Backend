-- Client Progress links: store an encrypted copy of each portal token so the
-- owning realtor can re-share the SAME link (public lookup stays hash-only).
ALTER TABLE portal_tokens ADD COLUMN token_ciphertext TEXT;
