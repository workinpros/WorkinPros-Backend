-- 0095_consult_request_listing.sql — Showing requests ride the unified
-- Requests flow: a request row can name the listing it is about.
-- Nullable; every existing row stays NULL (a plain Request).

ALTER TABLE realtor_consult_requests ADD COLUMN listing_id TEXT REFERENCES realtor_listings(id);
