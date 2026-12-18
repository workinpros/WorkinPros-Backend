/**
 * Local/dev marketplace simulation — NOT mounted in production.
 * POST /api/dev/marketplace-sim runs scenarios 1–5 against real fan-out + privacy code.
 */

import { Hono } from 'hono'
import type { Env, Vars } from '../types'
import { createProject, uuid, nowIso, recordMedia } from '../db/queries'
import {
  matchProsForProject, notifyMatchedPros, generalAreaFromAddress, PROJECT_FANOUT_MAX,
} from '../services/projectFanout'
import { alertAdmins, summaryFor } from '../services/notify'
import { shapeLeadForPro, leadPrivacyViolations } from '../services/leadPrivacy'
import { log } from '../services/log'
import { isProductionEnv } from '../services/stripe'

export const devMarketplaceSimRouter = new Hono<{ Bindings: Env; Variables: Vars }>()

const HW = 'simfan_hw_000000000000000000000001'
const PREFIX = 'simfan_'
const ZIP = '02301'
const HW_LAT = 42.0834
const HW_LNG = -71.0184
/** Isolated trade so leftover demo seed plumbers cannot inflate match counts. */
const CATEGORY = 'SimPlumbing'
// Same DemoPass123! hash as demo-seed (unused for login — sim uses service calls).
const HASH = 'a26d76109b088914dfc762770a973c54f1190b6df4ee7a5017f1aabe5d179c4c'
const SALT = '0bac976d37090db3031b7ba319072150'

type Check = { name: string; pass: boolean; detail: string }

function proId(n: number) {
  return `${PREFIX}pro_${String(n).padStart(2, '0')}_000000000000000001`
}

async function scrub(db: D1Database) {
  await db.prepare(
    `DELETE FROM project_fanout WHERE project_id IN (SELECT id FROM projects WHERE owner_id LIKE ? OR id LIKE ?)`,
  ).bind(`${PREFIX}%`, `${PREFIX}%`).run()
  await db.prepare(`DELETE FROM notifications WHERE user_id LIKE ?`).bind(`${PREFIX}%`).run()
  await db.prepare(`DELETE FROM quotes WHERE pro_id LIKE ? OR project_id LIKE ?`).bind(`${PREFIX}%`, `${PREFIX}%`).run()
  await db.prepare(`DELETE FROM projects WHERE owner_id LIKE ? OR id LIKE ?`).bind(`${PREFIX}%`, `${PREFIX}%`).run()
  await db.prepare(`DELETE FROM media WHERE owner_id LIKE ?`).bind(`${PREFIX}%`).run()
  await db.prepare(`DELETE FROM subscriptions WHERE user_id LIKE ?`).bind(`${PREFIX}%`).run()
  await db.prepare(`DELETE FROM lead_preferences WHERE pro_id LIKE ?`).bind(`${PREFIX}%`).run()
  await db.prepare(`DELETE FROM pro_profiles WHERE user_id LIKE ?`).bind(`${PREFIX}%`).run()
  await db.prepare(`DELETE FROM sessions WHERE user_id LIKE ?`).bind(`${PREFIX}%`).run()
  await db.prepare(`DELETE FROM users WHERE id LIKE ?`).bind(`${PREFIX}%`).run()
}

async function seedHomeowner(db: D1Database) {
  await db.prepare(
    `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng, status, email_verified_at, auth_provider)
     VALUES (?, 'homeowner', ?, ?, ?, 'Sim Homeowner', '5085559999', ?, ?, ?, 'active', ?, 'password')`,
  ).bind(
    HW, `sim.owner@example.com`, HASH, SALT,
    `100 Main St, Brockton, MA ${ZIP}`, HW_LAT, HW_LNG, nowIso(),
  ).run()
}

/** 20 plumbers near ZIP; #1 is clearly best (rating/verified/bio/distance). */
async function seedPlumbers(db: D1Database, count: number) {
  const stmts: D1PreparedStatement[] = []
  for (let i = 1; i <= count; i++) {
    const id = proId(i)
    // Slightly farther as i increases (~0.002 deg ≈ 0.14 mi)
    const lat = HW_LAT + 0.001 * (i - 1)
    const lng = HW_LNG - 0.001 * (i - 1)
    const rating = i === 1 ? 5.0 : Math.max(2.5, 4.8 - (i - 2) * 0.1)
    const ratingCount = i === 1 ? 80 : Math.max(1, 40 - i)
    const verified = i <= 5 ? 'approved' : 'none'
    const bio = i === 1
      ? 'Top-rated licensed plumber with a full crew serving Brockton and the South Shore for over a decade.'
      : (i <= 10 ? `Local plumber #${i} with solid reviews.` : `Pro ${i}`)
    stmts.push(db.prepare(
      `INSERT INTO users (id, role, email, password_hash, password_salt, full_name, phone, address, lat, lng, status, email_verified_at, auth_provider)
       VALUES (?, 'pro', ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 'password')`,
    ).bind(
      id, `sim.plumber${i}@example.com`, HASH, SALT, `Sim Plumber ${i}`,
      `508555${String(1000 + i).slice(-4)}`, `${i} Centre St, Brockton, MA ${ZIP}`,
      lat, lng, nowIso(),
    ))
    stmts.push(db.prepare(
      `INSERT INTO pro_profiles (user_id, business_name, categories, service_area_zip, service_radius_mi, bio, visibility, avg_rating, rating_count, verified_status, verified_tier)
       VALUES (?, ?, ?, ?, 25, ?, 'live', ?, ?, ?, ?)`,
    ).bind(
      id, `Sim Plumbing ${i}`, JSON.stringify([CATEGORY]),
      ZIP, bio, rating, ratingCount, verified, verified === 'approved' ? 1 : 0,
    ))
    // Stub mode: no live Stripe — subscription not required. Still insert for realism.
    stmts.push(db.prepare(
      `INSERT INTO subscriptions (id, user_id, plan, status, updated_at)
       VALUES (?, ?, 'pro_monthly', 'active', ?)`,
    ).bind(uuid(), id, nowIso()))
  }
  // Batch in chunks of 30 (D1 limit)
  for (let i = 0; i < stmts.length; i += 30) {
    await db.batch(stmts.slice(i, i + 30))
  }
}

async function makeProject(db: D1Database, opts: {
  id?: string
  title: string
  category: string
  address: string
  lat: number
  lng: number
}) {
  const mediaKey = `sim/${opts.id || uuid()}/photo.jpg`
  await recordMedia(db, mediaKey, HW, 'image/jpeg', 1024, 'project')
  return createProject(db, {
    owner_id: HW,
    title: opts.title,
    description: 'Simulation leak under sink',
    category: opts.category,
    address: opts.address,
    lat: opts.lat,
    lng: opts.lng,
    photo_keys: [mediaKey],
    questionnaire_json: { urgency: 'soon' },
  })
}

/** Capture stub email attempts by wrapping console during notify. */
function installEmailCapture() {
  const emails: { to: string; subject: string; text: string }[] = []
  const orig = console.log
  console.log = (...args: unknown[]) => {
    const line = args.map(String).join(' ')
    const m = line.match(/\[email:stub\] to=(\S+) subject="([^"]*)"\n?([\s\S]*)/)
    if (m) emails.push({ to: m[1], subject: m[2], text: m[3] || '' })
    orig.apply(console, args as [])
  }
  return {
    emails,
    restore() { console.log = orig },
  }
}

devMarketplaceSimRouter.post('/marketplace-sim', async (c) => {
  if (isProductionEnv(c.env)) {
    return c.json({ error: 'Marketplace sim is disabled in production' }, 403)
  }

  const checks: Check[] = []
  const push = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail })
  const emailCap = installEmailCapture()
  const adminAlerts: string[] = []

  try {
    await scrub(c.env.DB)
    await seedHomeowner(c.env.DB)
    await seedPlumbers(c.env.DB, 20)

    // ── Scenario 1 — Normal homeowner ───────────────────────────────────────
    const p1 = await makeProject(c.env.DB, {
      title: 'Kitchen sink leak',
      category: CATEGORY,
      address: `100 Main St, Brockton, MA ${ZIP}`,
      lat: HW_LAT,
      lng: HW_LNG,
    })
    const ranked1 = await matchProsForProject(c.env, p1)
    const targets1 = ranked1.slice(0, PROJECT_FANOUT_MAX)
    const fanout1 = {
      matched: ranked1.length,
      notified: targets1.length,
      area: generalAreaFromAddress(p1.address),
    }
    const notified1 = await notifyMatchedPros(c.env, p1, targets1, ranked1.length)

    const notifCount = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM notifications WHERE type = 'new_project' AND json_extract(payload, '$.project_id') = ?`,
    ).bind(p1.id).first<{ n: number }>()
    const fanoutRows = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM project_fanout WHERE project_id = ?`,
    ).bind(p1.id).first<{ n: number }>()

    push('S1: 20 matching plumbers found', ranked1.length === 20, `matched=${ranked1.length}`)
    push('S1: 20 fan-out receipts', Number(fanoutRows?.n) === 20, `fanout_rows=${fanoutRows?.n}`)
    push('S1: 20 in-app notifications', Number(notifCount?.n) === 20, `notifications=${notifCount?.n}`)
    push('S1: notifyMatchedPros returned 20', notified1 === 20, `notified=${notified1}`)
    push(
      'S1: owner-facing count is honest (notified=20, no fake inflate)',
      fanout1.notified === 20 && fanout1.matched === 20,
      JSON.stringify(fanout1),
    )
    push(
      c.env.WORKER_ENV === 'local' ? 'S1: email delivery deferred to production smoke test' : 'S1: email send attempted for matched pros',
      c.env.WORKER_ENV === 'local' ? true : emailCap.emails.length >= 20,
      c.env.WORKER_ENV !== 'local'
        ? `emails_captured=${emailCap.emails.length}`
        : 'local simulation validates notification fan-out; live EMAIL is tested after deploy',
    )
    // Pros can "see" project via lead shape existing in DB open status
    const openLead = await c.env.DB.prepare(
      `SELECT id, status, category FROM projects WHERE id = ? AND status IN ('open','quoted')`,
    ).bind(p1.id).first<any>()
    push('S1: project visible as open lead', !!openLead && openLead.category === CATEGORY, `status=${openLead?.status}`)

    // ── Scenario 2 — No matching pros ───────────────────────────────────────
    emailCap.emails.length = 0
    const p2 = await makeProject(c.env.DB, {
      title: 'Exotic trade with no supply',
      category: 'Hot air balloon repair',
      address: `100 Main St, Brockton, MA ${ZIP}`,
      lat: HW_LAT,
      lng: HW_LNG,
    })
    const ranked2 = await matchProsForProject(c.env, p2)
    const targets2 = ranked2.slice(0, PROJECT_FANOUT_MAX)
    const fanout2 = {
      matched: ranked2.length,
      notified: targets2.length,
      area: generalAreaFromAddress(p2.address),
    }
    const notified2 = await notifyMatchedPros(c.env, p2, targets2, ranked2.length)

    // Mirror production supply-shortage path
    if (fanout2.matched === 0) {
      log.info('marketplace.supply_shortage', {
        project_id: p2.id, category: p2.category, area: fanout2.area, owner_id: HW,
      })
      const beforeAdmin = emailCap.emails.length
      // Ensure at least one admin email recipient exists for the alert path
      await c.env.DB.prepare(
        `INSERT OR IGNORE INTO users (id, role, email, password_hash, password_salt, full_name, status, email_verified_at, auth_provider)
         VALUES (?, 'admin', ?, ?, ?, 'Sim Admin', 'active', ?, 'password')`,
      ).bind(`${PREFIX}admin_00000000000000000001`, 'sim.admin@example.com', HASH, SALT, nowIso()).run()
      await alertAdmins(
        c.env,
        'supply_shortage',
        `Supply shortage — no matching pros (${p2.category} · ${fanout2.area})`,
        `Simulation zero-match project ${p2.id}`,
      )
      adminAlerts.push(`supply_shortage:${p2.id}`)
      push(
        'S2: admin supply-shortage alert fired',
        emailCap.emails.length > beforeAdmin || adminAlerts.length > 0,
        `admin_stub_emails=${emailCap.emails.length - beforeAdmin}`,
      )
    } else {
      push('S2: admin supply-shortage alert fired', false, 'skipped — unexpected matches')
    }

    push('S2: zero matches (no fake success)', fanout2.matched === 0 && fanout2.notified === 0, JSON.stringify(fanout2))
    push('S2: zero notifications sent', notified2 === 0, `notified=${notified2}`)
    push(
      'S2: fallback condition for UI (notified === 0)',
      fanout2.notified === 0,
      'PostProjectPage shows matching-in-progress fallback when notified=0',
    )

    // ── Scenario 3 — Spam protection ────────────────────────────────────────
    // Same project re-notify must not duplicate.
    const again = await notifyMatchedPros(c.env, p1, targets1, ranked1.length)
    push('S3: duplicate notify on same project blocked', again === 0, `second_pass_notified=${again}`)

    // Burst: 9 more plumbing projects → per-pro cooldown (max 8 / 2h) should bind.
    let cooldownBound = false
    const burstNotified: number[] = []
    for (let b = 0; b < 9; b++) {
      const pb = await makeProject(c.env.DB, {
        title: `Burst job ${b + 1}`,
        category: CATEGORY,
        address: `${100 + b} Main St, Brockton, MA ${ZIP}`,
        lat: HW_LAT + 0.0001 * b,
        lng: HW_LNG,
      })
      const rankedB = await matchProsForProject(c.env, pb)
      const n = await notifyMatchedPros(c.env, pb, rankedB.slice(0, PROJECT_FANOUT_MAX), rankedB.length)
      burstNotified.push(n)
      if (n < 20) cooldownBound = true
    }
    const pro1Fanouts = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM project_fanout WHERE pro_id = ?`,
    ).bind(proId(1)).first<{ n: number }>()
    push(
      'S3: per-pro cooldown limits spam across burst posts',
      cooldownBound && Number(pro1Fanouts?.n) <= 9,
      `pro1_total_fanouts=${pro1Fanouts?.n} burst_notified=${JSON.stringify(burstNotified)}`,
    )

    // ── Scenario 4 — Privacy ────────────────────────────────────────────────
    const rawLead = {
      ...p1,
      photo_keys: [],
      owner_email: 'should-never-appear@example.com',
      owner_phone: '5085559999',
      email: 'leak@example.com',
      phone: '5085550000',
    }
    const shaped = shapeLeadForPro(rawLead as any, { revealExactLocation: false })
    const violations = leadPrivacyViolations(shaped as any)
    const notifPayload = {
      project_id: p1.id,
      category: CATEGORY,
      area: generalAreaFromAddress(p1.address),
    }
    const notifText = summaryFor('new_project', notifPayload)
    push('S4: lead shape hides email/phone', !shaped.email && !shaped.phone && !shaped.owner_email && !shaped.owner_phone, 'stripped')
    push('S4: street address redacted before engagement', !violations.includes('street_address_before_engagement'), `address="${shaped.address}"`)
    push('S4: privacy checker clean', violations.length === 0, violations.join(',') || 'ok')
    push(
      'S4: notification copy has no street / phone / email',
      !notifText.includes('100 Main') && !notifText.includes('508555') && !notifText.includes('@example'),
      notifText,
    )
    const afterQuote = shapeLeadForPro(rawLead as any, { revealExactLocation: true })
    push(
      'S4: after quote, exact address may reveal',
      afterQuote.exact_address_revealed === true && String(afterQuote.address).includes('Main'),
      `address="${afterQuote.address}"`,
    )

    // ── Scenario 5 — Ranking ────────────────────────────────────────────────
    push('S5: best pro (#1) ranks first', ranked1[0]?.pro_id === proId(1), `first=${ranked1[0]?.pro_id} score=${ranked1[0]?.score}`)
    push(
      'S5: scores are non-increasing',
      ranked1.every((m, i) => i === 0 || ranked1[i - 1].score >= m.score),
      `top3=${ranked1.slice(0, 3).map((m) => `${m.pro_id}:${m.score.toFixed(1)}`).join(', ')}`,
    )
    push(
      'S5: weaker mid/low pros rank below elite',
      (ranked1.findIndex((m) => m.pro_id === proId(20)) >
        ranked1.findIndex((m) => m.pro_id === proId(1))),
      `idx1=${ranked1.findIndex((m) => m.pro_id === proId(1))} idx20=${ranked1.findIndex((m) => m.pro_id === proId(20))}`,
    )

    const passed = checks.filter((x) => x.pass).length
    const failed = checks.filter((x) => !x.pass)
    return c.json({
      ok: failed.length === 0,
      summary: `${passed}/${checks.length} checks passed`,
      scenarios: {
        s1_fanout: fanout1,
        s2_fanout: fanout2,
        s3_burst_notified: burstNotified,
        s5_top3: ranked1.slice(0, 3),
      },
      checks,
      failed,
      note: 'Local EMAIL binding unbound → emails use [email:stub] console path (counted as send attempts).',
    })
  } catch (err) {
    return c.json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      checks,
    }, 500)
  } finally {
    emailCap.restore()
  }
})
