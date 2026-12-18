-- Real published reviews for temp.pro@workinpros.demo (shows 5 but had 0 rows).

INSERT OR REPLACE INTO bookings (
  id, source_type, source_id, project_id, quick_job_id,
  homeowner_id, pro_id, amount_cents, scheduled_at, status, completed_at,
  pro_marked_done_at
) VALUES
('tempreviewbook0000000000000001', 'quote', 'tempreviewsrc0000000000000001', NULL, NULL, 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 42000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-60 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-55 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-56 days')),
('tempreviewbook0000000000000002', 'quote', 'tempreviewsrc0000000000000002', NULL, NULL, 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 28500, strftime('%Y-%m-%dT%H:%M:%fZ','now','-45 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-40 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-41 days')),
('tempreviewbook0000000000000003', 'quote', 'tempreviewsrc0000000000000003', NULL, NULL, 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 61000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-25 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-26 days')),
('tempreviewbook0000000000000004', 'quote', 'tempreviewsrc0000000000000004', NULL, NULL, 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 17500, strftime('%Y-%m-%dT%H:%M:%fZ','now','-18 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-14 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 days')),
('tempreviewbook0000000000000005', 'quote', 'tempreviewsrc0000000000000005', NULL, NULL, 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 53000, strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 days'), 'completed', strftime('%Y-%m-%dT%H:%M:%fZ','now','-6 days'), strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days'));

INSERT OR REPLACE INTO reviews (
  id, booking_id, author_id, target_id, direction, rating, comment, is_published, published_at
) VALUES
('tempreview00000000000000000001', 'tempreviewbook0000000000000001', 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 'hw_to_pro', 5, 'Came out the same day and fixed our issue quickly. Clear pricing and clean work.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-54 days')),
('tempreview00000000000000000002', 'tempreviewbook0000000000000002', 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 'hw_to_pro', 5, 'Great communication before arrival. Job looked professional when they finished.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-39 days')),
('tempreview00000000000000000003', 'tempreviewbook0000000000000003', 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 'hw_to_pro', 4, 'Solid work overall. Took a bit longer than expected but quality was good.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-24 days')),
('tempreview00000000000000000004', 'tempreviewbook0000000000000004', 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 'hw_to_pro', 5, 'Fast handyman help and left the space tidy. Would hire again.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-13 days')),
('tempreview00000000000000000005', 'tempreviewbook0000000000000005', 'demoportalowner000000000000001', 'temp48pro00000000000000000001', 'hw_to_pro', 5, 'Explained the repair options clearly and got it done right the first time.', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 days'));

UPDATE pro_profiles
SET avg_rating = 4.8,
    rating_count = 5,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE user_id = 'temp48pro00000000000000000001';
