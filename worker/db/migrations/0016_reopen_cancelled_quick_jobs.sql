-- Backfill: Quick Jobs that were awarded (booked) but whose booking was later cancelled
-- were left stuck in 'awarded' by the pre-existing data. Put them back on the open board so
-- pros can bid again. Mirrors reopenQuickJobAfterCancel(): the pro who cancelled stays declined,
-- every other bidder is reactivated to 'sent', and the job returns to 'open'.
--
-- Target = awarded jobs with a cancelled Quick-Job booking and NO still-active booking.
-- Steps run bids-first (while the job is still 'awarded') so the flip to 'open' can't be
-- confused with jobs that were already open.

-- 1) Reactivate the non-cancelling bidders' declined bids on the target jobs.
UPDATE quick_job_bids
SET status = 'sent'
WHERE status = 'declined'
  AND quick_job_id IN (
    SELECT j.id FROM quick_jobs j
    WHERE j.status = 'awarded'
      AND EXISTS (SELECT 1 FROM bookings b
                  WHERE b.source_type = 'quick_job' AND b.quick_job_id = j.id AND b.status = 'cancelled')
      AND NOT EXISTS (SELECT 1 FROM bookings b
                      WHERE b.source_type = 'quick_job' AND b.quick_job_id = j.id
                        AND b.status IN ('confirmed','in_progress','completed'))
  )
  AND pro_id NOT IN (
    SELECT b.pro_id FROM bookings b
    WHERE b.source_type = 'quick_job' AND b.quick_job_id = quick_job_bids.quick_job_id
      AND b.status = 'cancelled'
  );

-- 2) Decline the awarded (accepted) bid of the pro whose booking was cancelled.
UPDATE quick_job_bids
SET status = 'declined'
WHERE status = 'accepted'
  AND quick_job_id IN (
    SELECT j.id FROM quick_jobs j
    WHERE j.status = 'awarded'
      AND EXISTS (SELECT 1 FROM bookings b
                  WHERE b.source_type = 'quick_job' AND b.quick_job_id = j.id AND b.status = 'cancelled')
      AND NOT EXISTS (SELECT 1 FROM bookings b
                      WHERE b.source_type = 'quick_job' AND b.quick_job_id = j.id
                        AND b.status IN ('confirmed','in_progress','completed'))
  )
  AND pro_id IN (
    SELECT b.pro_id FROM bookings b
    WHERE b.source_type = 'quick_job' AND b.quick_job_id = quick_job_bids.quick_job_id
      AND b.status = 'cancelled'
  );

-- 3) Reopen the jobs.
UPDATE quick_jobs
SET status = 'open', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE status = 'awarded'
  AND EXISTS (SELECT 1 FROM bookings b
              WHERE b.source_type = 'quick_job' AND b.quick_job_id = quick_jobs.id AND b.status = 'cancelled')
  AND NOT EXISTS (SELECT 1 FROM bookings b
                  WHERE b.source_type = 'quick_job' AND b.quick_job_id = quick_jobs.id
                    AND b.status IN ('confirmed','in_progress','completed'));
