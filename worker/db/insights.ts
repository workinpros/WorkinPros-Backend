// Business Insights (p235) — counting + aggregation for the owner-only
// Insights page. Design rules (Gabriel, Dec 8, 2026):
//  - Real data only. Every number comes from rows the product already keeps,
//    plus three small server-side counters built for this page.
//  - Profile views are counted inside GET /pros/:id and GET /realtors/:id so
//    the app and the website land in ONE count — no double-counting.
//  - One counted view per viewer per profile per day; the owner's own views
//    never count; known bots and failed loads never count.
//  - Counts fold into daily-totals tables so reads stay cheap at scale.

import { hashToken } from '../auth/session'
import { getProProfile, getProResponseStats } from './queries'

export interface ViewerCtx {
  viewerId: string | null
  ip: string | null
  userAgent: string | null
  /** Server secret for the guest fingerprint HMAC; never stored or logged. */
  fingerprintKey?: string | null
}

const BOT_MARKERS = [
  'bot', 'crawl', 'spider', 'slurp', 'bingpreview', 'facebookexternalhit',
  'embedly', 'headless', 'lighthouse', 'pingdom', 'uptimerobot',
  'curl/', 'wget/', 'python-requests', 'python-urllib', 'go-http-client',
  'okhttp', 'java/', 'node-fetch', 'axios/',
]

export function isBotUserAgent(ua: string | null): boolean {
  // No user-agent at all is not a real browser or app — treat as a bot so
  // health checks and scripts never inflate a member's numbers.
  if (!ua || !ua.trim()) return true
  const s = ua.toLowerCase()
  return BOT_MARKERS.some((b) => s.includes(b))
}

export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export function addDays(day: string, n: number): string {
  const d = new Date(day + 'T00:00:00.000Z')
  d.setUTCDate(d.getUTCDate() + n)
  return utcDay(d)
}

async function viewerKey(profileUserId: string, ctx: ViewerCtx): Promise<string | null> {
  if (ctx.viewerId) {
    return ctx.viewerId === profileUserId ? null : 'u:' + ctx.viewerId
  }
  const raw = (ctx.ip ?? 'anon') + '|' + (ctx.userAgent ?? '')
  const secret = String(ctx.fingerprintKey ?? '').trim()
  if (!secret) return 'g:' + await hashToken(raw)
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(raw)))
  return 'g:' + [...sig].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Count one profile view if the rules allow it. Returns true when counted.
 *  Fail-silent by design: a counting hiccup must never break a profile load. */
export async function recordProfileView(
  db: D1Database, profileUserId: string, ctx: ViewerCtx,
): Promise<boolean> {
  try {
    if (isBotUserAgent(ctx.userAgent)) return false
    const key = await viewerKey(profileUserId, ctx)
    if (!key) return false
    const day = utcDay(new Date())
    const ins = await db.prepare(
      'INSERT OR IGNORE INTO profile_view_dedupe (profile_user_id, viewer_key, day) VALUES (?, ?, ?)',
    ).bind(profileUserId, key, day).run()
    if ((ins.meta?.changes ?? 0) !== 1) return false
    await db.prepare(
      `INSERT INTO profile_view_days (profile_user_id, day, views) VALUES (?, ?, 1)
       ON CONFLICT(profile_user_id, day) DO UPDATE SET views = views + 1`,
    ).bind(profileUserId, day).run()
    return true
  } catch {
    return false
  }
}

/** Count one phone tap on a public profile. A tap is a tap — never a call. */
export async function recordPhoneTap(
  db: D1Database, profileUserId: string, ctx: ViewerCtx,
): Promise<boolean> {
  try {
    if (isBotUserAgent(ctx.userAgent)) return false
    const key = await viewerKey(profileUserId, ctx)
    if (!key) return false
    const day = utcDay(new Date())
    const ins = await db.prepare(
      'INSERT OR IGNORE INTO phone_tap_dedupe (profile_user_id, viewer_key, day) VALUES (?, ?, ?)',
    ).bind(profileUserId, key, day).run()
    if ((ins.meta?.changes ?? 0) !== 1) return false
    await db.prepare(
      `INSERT INTO phone_tap_days (profile_user_id, day, taps) VALUES (?, ?, 1)
       ON CONFLICT(profile_user_id, day) DO UPDATE SET taps = taps + 1`,
    ).bind(profileUserId, day).run()
    return true
  } catch {
    return false
  }
}

/** Count one Client Progress (portal) page load for the owning realtor.
 *  Deduped per link per viewer per day; the realtor's own previews don't count. */
export async function recordPortalView(
  db: D1Database, tokenHash: string, realtorId: string, ctx: ViewerCtx,
): Promise<boolean> {
  try {
    if (isBotUserAgent(ctx.userAgent)) return false
    if (ctx.viewerId && ctx.viewerId === realtorId) return false
    const key = await viewerKey(realtorId, ctx)
    if (!key) return false
    const day = utcDay(new Date())
    const ins = await db.prepare(
      'INSERT OR IGNORE INTO portal_view_dedupe (token_hash, viewer_key, day) VALUES (?, ?, ?)',
    ).bind(tokenHash, key, day).run()
    if ((ins.meta?.changes ?? 0) !== 1) return false
    await db.prepare(
      `INSERT INTO portal_view_days (realtor_id, day, views) VALUES (?, ?, 1)
       ON CONFLICT(realtor_id, day) DO UPDATE SET views = views + 1`,
    ).bind(realtorId, day).run()
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

export type InsightsPeriod = '7' | '30' | '90' | 'all'

export interface InsightStat {
  key: string
  label: string
  sublabel: string
  kind: 'count' | 'percent' | 'rating'
  value: number | null
  prev_value: number | null
  change_pct: number | null
  change_pp: number | null
  is_new: boolean
  sample?: number
  note?: string
}

interface DayWin { startDay: string | null; endDay: string } // [startDay, endDay) by UTC day

function windows(period: InsightsPeriod, today: string): { cur: DayWin; prev: DayWin | null } {
  const endDay = addDays(today, 1)
  if (period === 'all') return { cur: { startDay: null, endDay }, prev: null }
  const n = Number(period)
  const curStart = addDays(today, -(n - 1))
  return {
    cur: { startDay: curStart, endDay },
    prev: { startDay: addDays(curStart, -n), endDay: curStart },
  }
}

function tsBounds(w: DayWin): { startTs: string | null; endTs: string } {
  return { startTs: w.startDay ? w.startDay + 'T00:00:00.000Z' : null, endTs: w.endDay + 'T00:00:00.000Z' }
}

async function countTs(
  db: D1Database, baseSql: string, binds: unknown[], timeExpr: string, w: DayWin,
): Promise<number> {
  const { startTs, endTs } = tsBounds(w)
  let sql = baseSql
  const args = [...binds]
  if (startTs) { sql += ` AND ${timeExpr} >= ?`; args.push(startTs) }
  sql += ` AND ${timeExpr} < ?`
  args.push(endTs)
  const row = await db.prepare(sql).bind(...args).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

async function sumDaily(
  db: D1Database, table: 'profile_view_days' | 'phone_tap_days' | 'portal_view_days',
  idCol: string, valCol: string, id: string, w: DayWin,
): Promise<number> {
  let sql = `SELECT COALESCE(SUM(${valCol}), 0) AS n FROM ${table} WHERE ${idCol} = ? AND day < ?`
  const args: unknown[] = [id, w.endDay]
  if (w.startDay) { sql += ' AND day >= ?'; args.push(w.startDay) }
  const row = await db.prepare(sql).bind(...args).first<{ n: number }>()
  return Number(row?.n ?? 0)
}

function countStat(
  key: string, label: string, sublabel: string, cur: number, prev: number | null,
): InsightStat {
  let change_pct: number | null = null
  let is_new = false
  if (prev !== null) {
    if (prev === 0) is_new = cur > 0
    else change_pct = Math.round(((cur - prev) / prev) * 100)
  }
  return {
    key, label, sublabel, kind: 'count',
    value: cur, prev_value: prev, change_pct, change_pp: null, is_new,
  }
}

function percentStat(
  key: string, label: string, sublabel: string,
  cur: number | null, prev: number | null, extra?: Partial<InsightStat>,
): InsightStat {
  const change_pp = cur !== null && prev !== null ? Math.round((cur - prev) * 10) / 10 : null
  return {
    key, label, sublabel, kind: 'percent',
    value: cur, prev_value: prev, change_pct: null, change_pp, is_new: false,
    ...extra,
  }
}

/** Quotes SENT in the window whose status is now 'accepted', over all quotes
 *  sent in the window — Gabriel's cohort rule. Bookings never enter this. */
async function quoteSuccessPct(db: D1Database, proId: string, w: DayWin): Promise<number | null> {
  const { startTs, endTs } = tsBounds(w)
  // p449 (audit C18/127): withdrawn quotes (incl. corrected re-quotes,
  // whose old row is withdrawn) leave the denominator entirely --
  // fixing a price must not drag the success rate down.
  let sql = 'SELECT COUNT(*) AS sent, SUM(CASE WHEN status = \'accepted\' THEN 1 ELSE 0 END) AS accepted FROM quotes WHERE pro_id = ? AND status != \'withdrawn\''
  const args: unknown[] = [proId]
  if (startTs) { sql += ' AND created_at >= ?'; args.push(startTs) }
  sql += ' AND created_at < ?'
  args.push(endTs)
  const row = await db.prepare(sql).bind(...args).first<{ sent: number; accepted: number | null }>()
  const sent = Number(row?.sent ?? 0)
  if (!sent) return null
  return Math.round((Number(row?.accepted ?? 0) / sent) * 100)
}

async function viewsSeries(
  db: D1Database, profileUserId: string, period: InsightsPeriod, cur: DayWin, today: string,
): Promise<{ granularity: 'day' | 'week'; points: { day: string; value: number }[] }> {
  const { results } = await db.prepare(
    'SELECT day, views FROM profile_view_days WHERE profile_user_id = ? AND day < ?' +
    (cur.startDay ? ' AND day >= ?' : '') + ' ORDER BY day ASC',
  ).bind(...(cur.startDay ? [profileUserId, cur.endDay, cur.startDay] : [profileUserId, cur.endDay]))
    .all<{ day: string; views: number }>()
  const byDay = new Map((results ?? []).map((r) => [r.day, Number(r.views) || 0]))

  if (period !== 'all') {
    const points: { day: string; value: number }[] = []
    let d = cur.startDay as string
    while (d < cur.endDay) {
      points.push({ day: d, value: byDay.get(d) ?? 0 })
      d = addDays(d, 1)
    }
    return { granularity: 'day', points }
  }

  // All time: weekly buckets (weeks start Monday), zero-filled from the
  // first recorded week through the current week.
  const weekStart = (day: string) => {
    const dow = new Date(day + 'T00:00:00.000Z').getUTCDay() // 0 = Sunday
    return addDays(day, -((dow + 6) % 7))
  }
  const byWeek = new Map<string, number>()
  for (const [day, v] of byDay) {
    const w = weekStart(day)
    byWeek.set(w, (byWeek.get(w) ?? 0) + v)
  }
  const firstWeek = byWeek.size ? [...byWeek.keys()].sort()[0] : weekStart(today)
  const points: { day: string; value: number }[] = []
  let w = firstWeek
  const lastWeek = weekStart(today)
  while (w <= lastWeek) {
    points.push({ day: w, value: byWeek.get(w) ?? 0 })
    w = addDays(w, 7)
  }
  return { granularity: 'week', points }
}

export async function getInsights(
  db: D1Database, userId: string, role: 'pro' | 'realtor', period: InsightsPeriod,
) {
  const today = utcDay(new Date())
  const { cur, prev } = windows(period, today)
  // p371: every read below is independent (fixed user, fixed windows, no
  // write in between), so current+previous and the stats themselves run
  // together. Same queries and math as the serial version.
  const both = async (fn: (w: DayWin) => Promise<number>) => {
    const [c, p] = await Promise.all([fn(cur), prev ? fn(prev) : Promise.resolve(null)])
    return { cur: c, prev: p }
  }

  const [views, saves, messages, phoneTaps, series, trackingSince] = await Promise.all([
    both((w) => sumDaily(db, 'profile_view_days', 'profile_user_id', 'views', userId, w)),
    // Save EVENTS (0106): unsaving later does not erase the save.
    both((w) => countTs(db, 'SELECT COUNT(*) AS n FROM profile_save_events WHERE profile_user_id = ?', [userId], 'created_at', w)),
    // New conversations the OTHER person actually started with a message:
    // self-started and empty system threads never count.
    both((w) => countTs(
      db, `SELECT COUNT(*) AS n FROM conversations c
        WHERE (c.participant_a = ? OR c.participant_b = ?)
          AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.sender_id <> ?)
          AND (SELECT sender_id FROM messages m2 WHERE m2.conversation_id = c.id
                ORDER BY m2.created_at ASC, m2.rowid ASC LIMIT 1) <> ?`,
      // p449 (audit C18/127): dated by the FIRST message, not by when
      // the (possibly empty, earlier) conversation row was created.
      [userId, userId, userId, userId], '(SELECT MIN(m3.created_at) FROM messages m3 WHERE m3.conversation_id = c.id)', w)),
    both((w) => sumDaily(db, 'phone_tap_days', 'profile_user_id', 'taps', userId, w)),
    viewsSeries(db, userId, period, cur, today),
    // When honest view counting began for this profile: the first day a view
    // was recorded for them; falling back to the first day recorded anywhere
    // (the rollout), then today. The app labels the views numbers with it.
    // The fallback query stays conditional, exactly as before.
    (async () => {
      const own = await db.prepare('SELECT MIN(day) AS d FROM profile_view_days WHERE profile_user_id = ?')
        .bind(userId).first<{ d: string | null }>()
      if (own?.d) return own.d
      const any = await db.prepare('SELECT MIN(day) AS d FROM profile_view_days').first<{ d: string | null }>()
      return any?.d ?? today
    })(),
  ])

  const viewsStat = countStat('views', 'Profile views', 'People who opened your profile', views.cur, views.prev)
  const savesStat = countStat('saves', 'Profile saves', 'People who saved your profile', saves.cur, saves.prev)
  const messagesStat = countStat('messages', 'New messages', 'New conversations started with you', messages.cur, messages.prev)
  const phoneTapsStat = countStat('phone_taps', 'Phone taps', 'Taps on your call button — not completed calls', phoneTaps.cur, phoneTaps.prev)

  let cards: InsightStat[]
  let rows: InsightStat[]

  if (role === 'pro') {
    const [leads, quotesSent, jobsWon, jobsCompleted, reviewsNew, prof, resp, qsCur, qsPrev] = await Promise.all([
      both(async (w) => {
        const [projectLeads, junkLeads] = await Promise.all([
          countTs(db, 'SELECT COUNT(*) AS n FROM project_fanout WHERE pro_id = ?', [userId], 'notified_at', w),
          countTs(db, 'SELECT COUNT(*) AS n FROM junk_it_fanout WHERE pro_id = ?', [userId], 'notified_at', w),
        ])
        return projectLeads + junkLeads
      }),
      both((w) => countTs(db, 'SELECT COUNT(*) AS n FROM quotes WHERE pro_id = ?', [userId], 'created_at', w)),
      both((w) => countTs(
        // p449 (audit C18/127): cancelled bookings are not jobs won.
        db, "SELECT COUNT(*) AS n FROM bookings WHERE pro_id = ? AND status != 'cancelled'", [userId], 'created_at', w)),
      both((w) => countTs(
        db, "SELECT COUNT(*) AS n FROM bookings WHERE pro_id = ? AND status = 'completed'", [userId],
        'COALESCE(completed_at, updated_at)', w)),
      both((w) => countTs(
        db, "SELECT COUNT(*) AS n FROM reviews WHERE target_id = ? AND direction = 'hw_to_pro' AND is_published = 1",
        [userId], 'COALESCE(published_at, created_at)', w)),
      getProProfile(db, userId),
      getProResponseStats(db, userId),
      quoteSuccessPct(db, userId, cur),
      prev ? quoteSuccessPct(db, userId, prev) : Promise.resolve(null),
    ])
    const ratingStat: InsightStat = {
      key: 'rating_avg', label: 'Average rating', sublabel: 'Across all your published reviews',
      kind: 'rating',
      value: prof && Number(prof.rating_count ?? 0) > 0 ? Math.round(Number(prof.avg_rating ?? 0) * 10) / 10 : null,
      prev_value: null, change_pct: null, change_pp: null, is_new: false,
      sample: Number(prof?.rating_count ?? 0),
      note: Number(prof?.rating_count ?? 0) > 0 ? undefined : 'No reviews yet',
    }

    // The existing response rate, exactly as already computed for the public
    // profile (share of inbound threads replied to, last 50 threads, hidden
    // below a 3-thread sample). It is a current snapshot, not period-bound.
    const responseStat = percentStat(
      'response_rate', 'Response rate', 'Share of message threads you replied to',
      resp ? Math.round(resp.rate * 100) : null, null,
      resp
        ? { sample: resp.sample, note: `Based on your last ${resp.sample} message threads` }
        : { note: 'Not enough messages yet — this appears after a few conversations' },
    )

    const quoteSuccessStat = percentStat(
      'quote_success', 'Quote success', '% of your quotes accepted', qsCur, qsPrev,
      qsCur === null ? { note: 'No quotes sent in this period' } : undefined,
    )

    cards = [
      viewsStat,
      countStat('leads', 'New leads', 'Jobs sent to you that match your trades', leads.cur, leads.prev),
      countStat('quotes_sent', 'Quotes sent', 'Quotes you sent to homeowners', quotesSent.cur, quotesSent.prev),
      countStat('jobs_won', 'Jobs won', 'Jobs booked with you through WorkinPros', jobsWon.cur, jobsWon.prev),
    ]
    rows = [
      countStat('jobs_completed', 'Jobs completed', 'Jobs you finished', jobsCompleted.cur, jobsCompleted.prev),
      savesStat,
      messagesStat,
      phoneTapsStat,
      countStat('reviews_new', 'New reviews', 'Reviews published in this period', reviewsNew.cur, reviewsNew.prev),
      ratingStat,
      responseStat,
      quoteSuccessStat,
    ]
  } else {
    const [requests, showings, inquiries, portalViews] = await Promise.all([
      both((w) => countTs(
        db, 'SELECT COUNT(*) AS n FROM realtor_consult_requests WHERE realtor_id = ? AND listing_id IS NULL',
        [userId], 'created_at', w)),
      both((w) => countTs(
        db, 'SELECT COUNT(*) AS n FROM realtor_consult_requests WHERE realtor_id = ? AND listing_id IS NOT NULL',
        [userId], 'created_at', w)),
      both((w) => countTs(
        db, 'SELECT COUNT(*) AS n FROM realtor_leads WHERE realtor_id = ?', [userId], 'created_at', w)),
      both((w) => sumDaily(db, 'portal_view_days', 'realtor_id', 'views', userId, w)),
    ])

    cards = [
      viewsStat,
      countStat('requests', 'Help requests', 'Buy or sell requests from homeowners', requests.cur, requests.prev),
      countStat('showings', 'Showing requests', 'Requests to see one of your listings', showings.cur, showings.prev),
      savesStat,
    ]
    rows = [
      countStat('inquiries', 'New inquiries', 'Contact-form inquiries from the website', inquiries.cur, inquiries.prev),
      messagesStat,
      phoneTapsStat,
      countStat('portal_views', 'Client Progress views', 'Times clients opened their progress page', portalViews.cur, portalViews.prev),
    ]
  }

  return {
    role,
    period,
    views_tracking_since: trackingSince,
    cards,
    rows,
    series: {
      label: 'Profile views',
      sublabel: 'People who opened your profile, per ' + (series.granularity === 'week' ? 'week' : 'day'),
      granularity: series.granularity,
      points: series.points,
    },
  }
}
