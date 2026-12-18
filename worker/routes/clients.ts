// Module 13 — Realtor core: client roster + aggregated dashboard. Mounted at /api root.

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { sessionGuard } from '../middleware/sessionGuard'
import { requireRole } from '../middleware/requireRole'
import { requireActiveSubscription } from '../middleware/requireSubscription'
import {
  listClients, createClient, getClient, updateClient, deleteClientForRealtor, listProjectsByOwner,
  listRealtorLeads, listTransactions,
} from '../db/queries'

export const clientsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()
clientsRouter.use('/clients', sessionGuard, requireRole('realtor'), requireActiveSubscription)
clientsRouter.use('/clients/*', sessionGuard, requireRole('realtor'), requireActiveSubscription)
clientsRouter.use('/realtor/*', sessionGuard, requireRole('realtor'), requireActiveSubscription)

clientsRouter.get('/clients', async (c) => {
  const rows = await listClients(c.env.DB, c.get('userId'))
  return c.json({ clients: rows })
})

clientsRouter.post('/clients', async (c) => {
  const b = await c.req.json().catch(() => ({})) as any
  if (!String(b.name ?? '').trim()) return c.json({ error: 'Client name is required' }, 400)
  const id = await createClient(c.env.DB, {
    realtor_id: c.get('userId'), name: String(b.name).trim().slice(0, 160),
    email: b.email ? String(b.email).slice(0, 200) : undefined, phone: b.phone ? String(b.phone).slice(0, 40) : undefined,
    address: b.address ? String(b.address).slice(0, 300) : undefined, notes: b.notes ? String(b.notes).slice(0, 5000) : undefined,
  })
  return c.json({ id }, 201)
})

clientsRouter.patch('/clients/:id', async (c) => {
  const client = await getClient(c.env.DB, c.req.param('id'))
  if (!client) return c.json({ error: 'Not found' }, 404)
  if (client.realtor_id !== c.get('userId')) return c.json({ error: 'Forbidden' }, 403)
  const b = await c.req.json().catch(() => ({})) as any
  const clean: Record<string, unknown> = {}
  for (const [k, max] of [['name', 160], ['email', 200], ['phone', 40], ['address', 300], ['notes', 5000]] as const) {
    if (b[k] !== undefined) clean[k] = b[k] === null ? null : String(b[k]).slice(0, max)
  }
  await updateClient(c.env.DB, client.id, clean)
  return c.json({ ok: true })
})

clientsRouter.delete('/clients/:id', async (c) => {
  const ok = await deleteClientForRealtor(c.env.DB, c.req.param('id'), c.get('userId'))
  if (!ok) return c.json({ error: 'Not found' }, 404)
  return c.json({ ok: true })
})

// GET /api/realtor/dashboard
clientsRouter.get('/realtor/dashboard', async (c) => {
  const id = c.get('userId')
  const [clients, projects, leads, transactions] = await Promise.all([
    listClients(c.env.DB, id), listProjectsByOwner(c.env.DB, id), listRealtorLeads(c.env.DB, id),
    listTransactions(c.env.DB, id),
  ])
  return c.json({
    clients: clients.length,
    active_projects: projects.filter((p: any) => ['open', 'quoted', 'booked', 'in_progress'].includes(p.status)).length,
    leads: leads.length,
    transactions: transactions.length,
    // p455 (audit 191): was slice(0, 5) — a 6th unanswered inquiry was
    // invisible in the Requests screens until a newer one was answered.
    // 50 is a page size, not a wall; the total rides along so counts
    // elsewhere can agree with what the screens can actually show.
    recent_leads: leads.filter((l: any) => !l.responded_at).slice(0, 50),
    unanswered_lead_total: leads.filter((l: any) => !l.responded_at).length,
  })
})
