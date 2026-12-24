// Per-person link maker API (Gabriel, Dec 24, 2026).
//
// POST /api/link-drafts — Benny's bot creates ONE pre-filled draft
//   from a lead's public post. Guarded by the LINK_MAKER_KEY secret
//   (x-link-maker-key header), which lives only in the backend's
//   secret store and in the bot's config — never in code. Answers
//   201 { code, path, expires_at }; the bot sends the person
//   https://www.workinpros.com/post-project?d=<code>.
// GET /api/link-drafts/:code — the Post a Project form reads the
//   prefill. Public by design: the unguessable code is the
//   capability. Unknown / expired / already-used codes answer 404
//   and the form opens normally, exactly as if no link existed.
//
// The person always confirms and posts themselves; creating a
// project still requires a signed-in account (see routes/projects).

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { rateLimit } from '../middleware/rateLimit'
import { createLinkDraft, getUsableLinkDraft, sanitizeLinkDraftInput } from '../services/linkDrafts'

export const linkDraftsRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

/** Length-checked compare so a wrong key leaks nothing through timing. */
function keyMatches(given: string, expected: string): boolean {
  if (!given || !expected || given.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

linkDraftsRouter.post('/', rateLimit({ max: 20, windowMs: 60_000, key: 'link-draft-create' }), async (c) => {
  const expected = String(c.env.LINK_MAKER_KEY || '')
  if (!expected) return c.json({ error: 'Link maker is not configured' }, 503)
  const given = String(c.req.header('x-link-maker-key') || '')
  if (!keyMatches(given, expected)) return c.json({ error: 'Invalid link maker key' }, 401)

  const b = await c.req.json().catch(() => null) as any
  if (!b || typeof b !== 'object') return c.json({ error: 'Invalid body' }, 400)
  const data = await sanitizeLinkDraftInput(c.env.DB, b)
  if (!data) return c.json({ error: 'Unknown service' }, 400)

  const { code, expires_at } = await createLinkDraft(c.env.DB, data)
  return c.json({ code, path: `/post-project?d=${code}`, expires_at }, 201)
})

linkDraftsRouter.get('/:code', rateLimit({ max: 60, windowMs: 60_000, key: 'link-draft-read' }), async (c) => {
  const draft = await getUsableLinkDraft(c.env.DB, c.req.param('code'))
  if (!draft) return c.json({ error: 'Not found' }, 404)
  return c.json({
    draft: {
      service: draft.service,
      title: draft.title,
      details: draft.details,
      zip: draft.zip,
      answers: draft.answers,
      expires_at: draft.expires_at,
    },
  })
})
