-- Hide obvious smoke / gibberish directory listings from the public site.
-- Safe to re-run. Does not delete accounts.

UPDATE pro_profiles
SET visibility = 'hidden', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE visibility = 'live'
  AND (
    lower(business_name) LIKE 'smoke %'
    OR lower(business_name) LIKE '%ihiuhi%'
    OR lower(business_name) LIKE '%vadvvbadihj%'
    OR lower(business_name) LIKE '%vbdbvdbvb%'
    OR lower(COALESCE(bio, '')) LIKE '%vadvvbadihj%'
    OR lower(COALESCE(bio, '')) LIKE '%nfgowqqegff%'
    OR lower(COALESCE(bio, '')) LIKE '%401-222-2222%'
  );

UPDATE realtor_profiles
SET visibility = 'hidden', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE visibility = 'live'
  AND (
    lower(COALESCE(brokerage, '')) LIKE 'smoke %'
    OR lower(COALESCE(headline, '')) LIKE 'smoke %'
    OR lower(COALESCE(bio, '')) LIKE '%vadvvbadihj%'
    OR lower(COALESCE(bio, '')) LIKE '%ihiuhi%'
  );
