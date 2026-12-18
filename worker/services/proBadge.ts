// p388: Pro badge levels (Gabriel Dec 15). Pure decision only --
// callers pass numbers the profile payloads already carry:
// jobs done = countCompletedJobsForPro (bookings status 'completed'),
// stars/count = pro_profiles.avg_rating / rating_count, the stored
// aggregate recomputeProRating keeps from published homeowner-to-Pro
// reviews (direction 'hw_to_pro', is_published = 1). That is the
// exact AVG, and it is compared exact here: 4.496 never rounds up
// into Silver. No reviews means rating null and no badge, never a
// fake rating. No response-rate gate. Thresholds rise together, so
// the highest level met always has the next level right after it.

export type ProBadgeEarned = 'silver' | 'gold' | 'top_pro'

export const PRO_BADGE_TARGETS = {
  silver: { jobs: 3, rating: 4.5 },
  gold: { jobs: 10, rating: 4.7 },
  top_pro: { jobs: 25, rating: 4.8 },
} as const

const ORDER: ProBadgeEarned[] = ['silver', 'gold', 'top_pro']

export function proBadgeFor(
  jobsDone: number,
  avgRating: number | null | undefined,
  reviewCount: number,
) {
  const jobs = Number.isFinite(Number(jobsDone)) ? Math.max(0, Math.floor(Number(jobsDone))) : 0
  const reviews = Number.isFinite(Number(reviewCount)) ? Math.max(0, Math.floor(Number(reviewCount))) : 0
  const rating = reviews > 0 && avgRating != null && Number.isFinite(Number(avgRating))
    ? Number(avgRating)
    : null
  let level: 'none' | ProBadgeEarned = 'none'
  if (rating !== null) {
    for (const key of ORDER) {
      const t = PRO_BADGE_TARGETS[key]
      if (jobs >= t.jobs && rating >= t.rating) level = key
    }
  }
  const idx = level === 'none' ? -1 : ORDER.indexOf(level)
  return {
    level,
    next_level: idx < ORDER.length - 1 ? ORDER[idx + 1] : null,
    jobs_done: jobs,
    rating,
    review_count: reviews,
    targets: PRO_BADGE_TARGETS,
  }
}
