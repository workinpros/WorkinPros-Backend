-- Unified Requests: new homeowner requests carry a buy/sell interest
-- and no appointment time. Legacy consult rows keep interest NULL and
-- their requested_at meaning is unchanged.
ALTER TABLE realtor_consult_requests ADD COLUMN interest TEXT;
