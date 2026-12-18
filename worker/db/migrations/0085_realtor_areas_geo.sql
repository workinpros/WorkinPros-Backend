-- Geocoded points for each realtor service area ("City, ST" -> lat/lng),
-- captured at profile-save time so directory search can match homeowners
-- against the areas a realtor serves, not just their home ZIP.
ALTER TABLE realtor_profiles ADD COLUMN areas_geo TEXT;
