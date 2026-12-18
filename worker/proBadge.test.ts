// p388: Pro badge backend. Exact thresholds, no rounding up, no
// fake rating; and the smoothness pins (public reuses numbers it
// already loaded, own profile counts beside the photos query).
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { proBadgeFor } from './services/proBadge'

test('p388 shape and empty start: no reviews, no badge, rating null', () => {
  assert.deepEqual(proBadgeFor(0, 0, 0), {
    level: 'none',
    next_level: 'silver',
    jobs_done: 0,
    rating: null,
    review_count: 0,
    targets: {
      silver: { jobs: 3, rating: 4.5 },
      gold: { jobs: 10, rating: 4.7 },
      top_pro: { jobs: 25, rating: 4.8 },
    },
  })
  // Plenty of jobs but nobody has reviewed: still no badge.
  assert.equal(proBadgeFor(30, null, 0).level, 'none')
  assert.equal(proBadgeFor(30, 5, 0).rating, null)
})

test('p388 exact boundaries earn Silver, Gold, Top Pro', () => {
  assert.deepEqual(
    [proBadgeFor(3, 4.5, 2).level, proBadgeFor(3, 4.5, 2).next_level],
    ['silver', 'gold'],
  )
  assert.deepEqual(
    [proBadgeFor(10, 4.7, 10).level, proBadgeFor(10, 4.7, 10).next_level],
    ['gold', 'top_pro'],
  )
  assert.deepEqual(
    [proBadgeFor(25, 4.8, 25).level, proBadgeFor(25, 4.8, 25).next_level],
    ['top_pro', null],
  )
  assert.equal(proBadgeFor(100, 5, 40).level, 'top_pro')
})

test('p388 jobs short or stars short never earn the badge', () => {
  assert.equal(proBadgeFor(2, 5, 2).level, 'none')
  assert.equal(proBadgeFor(9, 5, 9).level, 'silver')
  assert.equal(proBadgeFor(24, 5, 24).level, 'gold')
  assert.equal(proBadgeFor(3, 4.49, 3).level, 'none')
  assert.equal(proBadgeFor(10, 4.6, 10).level, 'silver')
  assert.equal(proBadgeFor(25, 4.75, 25).level, 'gold')
})

test('p388 the exact average decides; nothing rounds up to qualify', () => {
  const b = proBadgeFor(3, 4.496, 3)
  assert.equal(b.level, 'none')
  assert.equal(b.rating, 4.496)
  assert.equal(proBadgeFor(10, 4.6999, 10).level, 'silver')
  assert.equal(proBadgeFor(25, 4.7999, 25).level, 'gold')
})

test('p388 smoothness pins: no new endpoint, one parallel count at most', () => {
  const pros = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'routes/pros.ts'), 'utf8')
  // Own profile: the one added COUNT rides the existing photos wait.
  assert.match(pros, /const \[photos, jobsCompleted\] = await Promise\.all\(\[\s+listProfilePhotos\(c\.env\.DB, c\.get\('userId'\)\),\s+countCompletedJobsForPro\(c\.env\.DB, c\.get\('userId'\)\),\s+\]\)/)
  // Public profile: badge built from jobsCompleted + profile fields
  // it already loaded. countCompletedJobsForPro appears exactly 3x
  // in the file: the import, the own-profile count, the pre-existing
  // public Promise.all count -- so the public badge added no query.
  assert.match(pros, /pro_badge: proBadgeFor\(jobsCompleted, prof\.avg_rating, prof\.rating_count\)/)
  assert.equal((pros.match(/countCompletedJobsForPro/g) ?? []).length, 3)
  assert.doesNotMatch(pros, /pro-badge|proBadgeRouter/)
})
