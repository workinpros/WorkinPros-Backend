-- 0074_junk_it_improvements.sql — Junk It improvements, Phase 1.
-- Explicit pickup ZIP: drives discovery/distance; the street address stays on
-- the request for the winner reveal only. Pickup urgency: how fast the
-- homeowner wants the junk gone. Multi-select pickup locations ride in the
-- existing access TEXT column as a JSON array (legacy rows hold one bare
-- value and still parse). Stairs becomes a level in the existing INTEGER
-- column: 0 = no stairs, 1 = one flight, 2 = two or more flights (legacy
-- 1 = "stairs involved" reads as one flight).
ALTER TABLE junk_it_requests ADD COLUMN pickup_zip TEXT;
ALTER TABLE junk_it_requests ADD COLUMN urgency TEXT;
