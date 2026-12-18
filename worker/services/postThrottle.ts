// Hourly posting limit for homeowners: at most 2 projects and 2 quick jobs per hour.
// Backed by the durable post_events log so deleting a post does NOT reset the cooldown.

import { postThrottleStatus } from '../db/queries'

const HOUR_MS = 60 * 60 * 1000
export const MAX_POSTS_PER_HOUR = 2

export async function checkPostThrottle(
  db: D1Database, userId: string, kind: 'project' | 'quick_job',
): Promise<{ blocked: boolean; retryAfter: number }> {
  const sinceIso = new Date(Date.now() - HOUR_MS).toISOString()
  const { count, oldest } = await postThrottleStatus(db, userId, kind, sinceIso)
  if (count < MAX_POSTS_PER_HOUR) return { blocked: false, retryAfter: 0 }
  // Cooldown clears one hour after the oldest post still inside the window.
  const oldestMs = oldest ? Date.parse(oldest) : Date.now()
  const retryAfter = Math.max(1, Math.ceil((oldestMs + HOUR_MS - Date.now()) / 1000))
  return { blocked: true, retryAfter }
}

export function throttleMessage(kind: 'project' | 'quick_job', retryAfter: number): string {
  const label = kind === 'project' ? 'projects' : 'Quick Jobs'
  const mins = Math.max(1, Math.ceil(retryAfter / 60))
  return `You can only post ${MAX_POSTS_PER_HOUR} ${label} per hour. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`
}
