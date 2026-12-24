// Per-person link maker (Gabriel, Dec 24, 2026): Benny's lead-hunter
// bot reads a person's public post, then stores ONE pre-filled draft
// here and sends them a /post-project?d=<code> link. The person sees
// their own job almost done, confirms, and posts it themselves — the
// bot never posts for anyone, and creating a project still needs a
// signed-in account at the final Post tap, exactly as before.
//
// A draft is deliberately small and short-lived: it expires after a
// few days and is marked used by the first project created from it
// (one person, one job). Creation is guarded by the LINK_MAKER_KEY
// secret (routes/linkDrafts.ts); the read side needs no account —
// the unguessable code is the capability, like a portal link.

import { listServices } from '../db/queries'
import { questionnaireForService } from './questionnaire'
import { renamedServiceName } from './leadCategories'
import { canonicalizeCategories } from './serviceCategories'

export const LINK_DRAFT_TTL_MS = 4 * 24 * 60 * 60 * 1000 // 4 days
export const LINK_DRAFT_CAPS = {
  title: 160, // the projects route's own title cap
  details: 2000,
  answerText: 500,
  maxAnswers: 12,
} as const

export interface LinkDraftData {
  service: string
  title: string
  details: string
  zip: string
  answers: Record<string, string | boolean | number | string[]>
}

export interface LinkDraftRow extends LinkDraftData {
  code: string
  created_at: string
  expires_at: string
  used_at: string | null
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function cleanDetails(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/** Keep only answers the service's own questionnaire actually asks,
 *  with values that fit the question's shape. The backend catalog
 *  strips service-question options, so — exactly like creation
 *  validation — this is a shape check, not a re-judging of choices:
 *  strings for text/select, booleans for yes/no, finite numbers for
 *  number fields, string arrays for multiselect. Anything else is
 *  dropped, never guessed at. (For COMMON_END selects whose options
 *  ARE in the catalog — urgency, budget_band — the value must be one
 *  of the listed choices, so a bot typo can't pre-pick a band the
 *  form would never offer.)
 */
export function sanitizeLinkDraftAnswers(
  service: string,
  raw: unknown,
): Record<string, string | boolean | number | string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const fields = questionnaireForService(service)
  const byId = new Map(fields.map((f) => [f.id, f]))
  const out: Record<string, string | boolean | number | string[]> = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const field = byId.get(id)
    if (!field) continue
    if (typeof value === 'boolean') {
      if (field.type === 'yesno') out[id] = value
      continue
    }
    if (typeof value === 'number') {
      if (field.type === 'number' && Number.isFinite(value)) out[id] = value
      continue
    }
    if (Array.isArray(value)) {
      if (field.type !== 'multiselect') continue
      const items = value.filter((v): v is string => typeof v === 'string').map((v) => v.slice(0, 120)).slice(0, 12)
      if (items.length && (!field.options?.length || items.every((v) => field.options!.includes(v)))) out[id] = items
      continue
    }
    if (typeof value !== 'string') continue
    const text = value.trim().slice(0, LINK_DRAFT_CAPS.answerText)
    if (!text) continue
    if ((field.type === 'select') && field.options?.length && !field.options.includes(text)) continue
    if (field.type === 'yesno' || field.type === 'number' || field.type === 'multiselect') continue
    out[id] = text
    if (Object.keys(out).length >= LINK_DRAFT_CAPS.maxAnswers) break
  }
  return out
}

/**
 * Validate + clean a bot's create payload against the live registry.
 * Returns the canonical service name and cleaned fields, or null when
 * the service does not name a real registry service — the same rule
 * the 106 job-type links live by (a bad name is refused, never
 * half-applied). Optional fields that arrive malformed are dropped,
 * not fatal: a bad ZIP must not kill an otherwise good draft.
 */
export async function sanitizeLinkDraftInput(
  db: D1Database,
  body: any,
): Promise<LinkDraftData | null> {
  const rawService = cleanText(body?.service, 120)
  if (!rawService) return null
  const rows = await listServices(db)
  const names = rows.map((s) => String(s.name || '')).filter(Boolean)
  const canonical = canonicalizeCategories([renamedServiceName(rawService)], names)[0]
  if (!canonical || !names.includes(canonical)) return null

  const zipRaw = cleanText(body?.zip, 10)
  const zipMatch = zipRaw.match(/^(\d{5})(?:-\d{4})?$/)
  return {
    service: canonical,
    title: cleanText(body?.title, LINK_DRAFT_CAPS.title),
    details: cleanDetails(body?.details, LINK_DRAFT_CAPS.details),
    zip: zipMatch ? zipMatch[1] : '',
    answers: sanitizeLinkDraftAnswers(canonical, body?.answers),
  }
}

function newDraftCode(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export async function createLinkDraft(
  db: D1Database,
  data: LinkDraftData,
  now: Date = new Date(),
): Promise<{ code: string; expires_at: string }> {
  const code = newDraftCode()
  const expires = new Date(now.getTime() + LINK_DRAFT_TTL_MS)
  await db.prepare(
    `INSERT INTO link_drafts (code, service, title, details, zip, answers_json, created_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).bind(
    code, data.service, data.title, data.details, data.zip,
    JSON.stringify(data.answers), now.toISOString(), expires.toISOString(),
  ).run()
  return { code, expires_at: expires.toISOString() }
}

function rowToDraft(row: any): LinkDraftRow {
  let answers: Record<string, string | boolean | number | string[]> = {}
  try {
    const parsed = JSON.parse(String(row.answers_json || '{}'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) answers = parsed
  } catch { /* a corrupt payload reads as no answers, never a crash */ }
  return {
    code: String(row.code),
    service: String(row.service || ''),
    title: String(row.title || ''),
    details: String(row.details || ''),
    zip: String(row.zip || ''),
    answers,
    created_at: String(row.created_at || ''),
    expires_at: String(row.expires_at || ''),
    used_at: row.used_at ? String(row.used_at) : null,
  }
}

/** A draft the form may still use: exists, unexpired, unused.
 *  Anything else (unknown, expired, already posted from) reads as
 *  null and the form opens normally — a dead link is never an error
 *  page for the person holding it.
 */
export async function getUsableLinkDraft(
  db: D1Database,
  code: string,
  now: Date = new Date(),
): Promise<LinkDraftRow | null> {
  const clean = String(code || '').trim()
  if (!/^[a-f0-9]{32}$/.test(clean)) return null
  const row = await db.prepare('SELECT * FROM link_drafts WHERE code = ?').bind(clean).first<any>()
  if (!row) return null
  const draft = rowToDraft(row)
  if (draft.used_at) return null
  if (!(draft.expires_at > now.toISOString())) return null
  return draft
}

/** One person, one job: the first successful project creation from
 *  a draft retires it. Best-effort by design — the caller never fails
 *  a posting over this bookkeeping.
 */
export async function markLinkDraftUsed(
  db: D1Database,
  code: string,
  now: Date = new Date(),
): Promise<void> {
  const clean = String(code || '').trim()
  if (!/^[a-f0-9]{32}$/.test(clean)) return
  await db.prepare(
    'UPDATE link_drafts SET used_at = ? WHERE code = ? AND used_at IS NULL',
  ).bind(now.toISOString(), clean).run()
}
