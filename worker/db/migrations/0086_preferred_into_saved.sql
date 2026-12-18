-- Consolidate realtor Preferred pros into Saved (Gabriel, Nov 27):
-- realtors keep ONE list of contractors. Every preferred contractor
-- becomes a saved pro for that realtor. INSERT OR IGNORE plus the
-- saved_pros primary key (homeowner_id, pro_id) make this run
-- duplicate-proof, and preferred_contractors is left in place, so
-- nothing is lost.
INSERT OR IGNORE INTO saved_pros (homeowner_id, pro_id, created_at)
SELECT realtor_id, pro_id, created_at FROM preferred_contractors;
