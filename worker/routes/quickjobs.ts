// Module 5 — Quick Jobs (RETIRED, p406). Mounted at /api root.
//
// The UI has been fully retired for a while (index.ts redirects the old
// pages to the dashboards; no app or site screen calls these endpoints),
// but the write handlers stayed live, so an authenticated caller could
// still create, edit, and delete jobs, bid, and accept bids directly.
// Now every write under /quick-jobs and /quick-job-bids is a plain 410
// and the write handlers are gone. Reads stay exactly as they were, no
// row is deleted, and historical bookings, notifications, reviews, and
// admin list/cancel keep working off the same tables. Junk It is a
// separate router and separate tables and is not touched by this.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import { geocode, boundingBox, distanceMiles } from '../services/geocode'
import {
  getQuickJobById, listOpenQuickJobs, listQuickJobsByOwner,
  listBidsForQuickJob, listBidsByPro, getUserById, getProProfile,
  updateUserProfile,
} from '../db/queries'

export const quickJobsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
// Scoped guards (see quotes.ts note on shared root mounts). The subscription gate only bites
// pro/realtor callers — property owners read their jobs untouched.
quickJobsRouter.use('/quick-jobs', sessionGuard, requireActiveSubscription)
quickJobsRouter.use('/quick-jobs/*', sessionGuard, requireActiveSubscription)
quickJobsRouter.use('/quick-job-bids/*', sessionGuard, requireActiveSubscription)

// p406: the whole retired tree is read-only, including write paths that
// never existed, so nothing can be created, edited, deleted, bid on, or
// accepted here again. The guards above run first, as on the other
// retired routes (payment claims, Connect).
const quickJobsWritesRetired = async (c: any, next: () => Promise<void>) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') {
    return next()
  }
  return c.json({ error: 'Quick Jobs are retired — post a project instead.' }, 410)
}
quickJobsRouter.use('/quick-jobs', quickJobsWritesRetired)
quickJobsRouter.use('/quick-jobs/*', quickJobsWritesRetired)
quickJobsRouter.use('/quick-job-bids', quickJobsWritesRetired)
quickJobsRouter.use('/quick-job-bids/*', quickJobsWritesRetired)

function jsonArr(s: string): unknown[] { try { return JSON.parse(s) } catch { return [] } }
function shapeJob(j: any) { return { ...j, photo_keys: jsonArr(j.photo_keys) } }
// p370/p409: the open feed for pros carries no exact point and no exact
// address. Radius filtering above already ran on the real server-side
// coordinates, and no client reads a Quick Job point or street; the
// owner's own payloads keep shapeJob as-is, and an awarded pro keeps
// the address only through their own historical booking.
function shapeOpenJob(j: any) { return { ...shapeJob(j), address: null, lat: null, lng: null } }

// GET /api/quick-jobs — retired (Dec 16): no historical open feed at all.
// Owners keep /mine, Pros keep their own bids, admin keeps its list.
quickJobsRouter.get('/quick-jobs', requireRole('pro'), async (c) => {
  return c.json({ quick_jobs: [] })
})

// GET /api/quick-jobs/mine — property owner's own jobs.
quickJobsRouter.get('/quick-jobs/mine', requireRole('homeowner'), async (c) => {
  const rows = await listQuickJobsByOwner(c.env.DB, c.get('userId'))
  return c.json({ quick_jobs: rows.map(shapeJob) })
})

// GET /api/quick-jobs/bids/mine — pro's sent bids.
quickJobsRouter.get('/quick-jobs/bids/mine', requireRole('pro'), async (c) => {
  const rows = await listBidsByPro(c.env.DB, c.get('userId'))
  return c.json({ bids: rows })
})

// GET /api/quick-jobs/:id/bids — responses side by side (owner).
quickJobsRouter.get('/quick-jobs/:id/bids', async (c) => {
  const job = await getQuickJobById(c.env.DB, c.req.param('id'))
  if (!job) return c.json({ error: 'Not found' }, 404)
  if (job.owner_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  const bids = await listBidsForQuickJob(c.env.DB, job.id)
  return c.json({ quick_job: shapeJob(job), bids })
})
