-- Demo published reviews for pro@workinpros.demo (12 visible reviews).
-- Requires demo portal users from demo-portals.sql.

-- Completed bookings (needed for review FK)
INSERT OR REPLACE INTO bookings (
  id, source_type, source_id, project_id, quick_job_id,
  homeowner_id, pro_id, amount_cents, scheduled_at, status, completed_at,
  pro_marked_done_at
) VALUES
('demoreviewbook0000000000000001', 'quote', 'demoreviewsrc0000000000000001', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 48500, strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-85 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-86 days')),
('demoreviewbook0000000000000002', 'quote', 'demoreviewsrc0000000000000002', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 32000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-80 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-75 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-76 days')),
('demoreviewbook0000000000000003', 'quote', 'demoreviewsrc0000000000000003', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 67500, strftime('%Y-%m-%dT%H:%M:%fZ','now','-70 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-65 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-66 days')),
('demoreviewbook0000000000000004', 'quote', 'demoreviewsrc0000000000000004', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 21000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-60 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-55 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-56 days')),
('demoreviewbook0000000000000005', 'quote', 'demoreviewsrc0000000000000005', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 89000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-50 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-45 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-46 days')),
('demoreviewbook0000000000000006', 'quote', 'demoreviewsrc0000000000000006', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 15000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-42 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-38 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-39 days')),
('demoreviewbook0000000000000007', 'quote', 'demoreviewsrc0000000000000007', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 54000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-35 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-31 days')),
('demoreviewbook0000000000000008', 'quote', 'demoreviewsrc0000000000000008', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 27500, strftime('%Y-%m-%dT%H:%M:%fZ','now','-28 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-24 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-25 days')),
('demoreviewbook0000000000000009', 'quote', 'demoreviewsrc0000000000000009', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 41000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-22 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-18 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-19 days')),
('demoreviewbook0000000000000010', 'quote', 'demoreviewsrc0000000000000010', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 63000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-16 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-12 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-13 days')),
('demoreviewbook0000000000000011', 'quote', 'demoreviewsrc0000000000000011', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 19500, strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-8 days')),
('demoreviewbook0000000000000012', 'quote', 'demoreviewsrc0000000000000012', NULL, NULL, 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 72000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-6 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-4 days'));

INSERT OR REPLACE INTO reviews (
  id, booking_id, author_id, target_id, direction, rating, comment, is_published, published_at
) VALUES
('demoreview00000000000000000001', 'demoreviewbook0000000000000001', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Showed up on time and fixed our leak the same day. Clean work and fair price.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-84 days')),
('demoreview00000000000000000002', 'demoreviewbook0000000000000002', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Great communication before they arrived. Bathroom vanity install looks brand new.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-74 days')),
('demoreview00000000000000000003', 'demoreviewbook0000000000000003', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Roof patch held through a storm the next week. Would hire again.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-64 days')),
('demoreview00000000000000000004', 'demoreviewbook0000000000000004', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 4, 'Solid handyman work. Took a little longer than quoted but quality was good.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-54 days')),
('demoreview00000000000000000005', 'demoreviewbook0000000000000005', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Kitchen faucet and disposal swap — done carefully, no mess left behind.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-44 days')),
('demoreview00000000000000000006', 'demoreviewbook0000000000000006', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Quick electrical outlet fix. Explained the issue clearly before starting.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-37 days')),
('demoreview00000000000000000007', 'demoreviewbook0000000000000007', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Interior paint job looks sharp. Color matching was perfect.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-29 days')),
('demoreview00000000000000000008', 'demoreviewbook0000000000000008', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Gutter cleaning and minor repair. Friendly crew, finished early.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-23 days')),
('demoreview00000000000000000009', 'demoreviewbook0000000000000009', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 4, 'Good drywall patch. Texture blend is close enough that you barely notice.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-17 days')),
('demoreview00000000000000000010', 'demoreviewbook0000000000000010', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Door hardware and lock swap. Everything works smoothly.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-11 days')),
('demoreview00000000000000000011', 'demoreviewbook0000000000000011', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Pressure washing the driveway made a huge difference. Highly recommend.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-6 days')),
('demoreview00000000000000000012', 'demoreviewbook0000000000000012', 'demoportalowner000000000000001', 'demoportalpro00000000000000001', 'hw_to_pro', 5, 'Ceiling fan install — balanced and quiet. Professional from start to finish.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 days'));

UPDATE pro_profiles
SET avg_rating = 4.9,
    rating_count = 12,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE user_id = 'demoportalpro00000000000000001';
