-- Pro profile badges no longer gate services, leads, or quotes.
-- Keep the legacy column for schema compatibility, but neutralize every value.
UPDATE services SET requires_verification = 0 WHERE requires_verification <> 0;
