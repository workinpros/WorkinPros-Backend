-- Apple IAP signup link: a held (pending) signup gets a UUID the app passes
-- to StoreKit as appAccountToken, so an Apple purchase — and its server
-- notifications — can be tied to the signup before the account exists.
ALTER TABLE pending_signups ADD COLUMN apple_link_token TEXT;
