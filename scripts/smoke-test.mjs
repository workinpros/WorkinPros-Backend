#!/usr/bin/env node
/** API smoke tests for referral, preferred contractors, admin search, portal expiry. */
import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const __filename = fileURLToPath(import.meta.url)
const ROOT = path.dirname(__filename)
const PROJECT = path.dirname(ROOT)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:8787'
const LOCAL_D1 = process.env.SMOKE_LOCAL !== '0'
const ts = Date.now()
const PASS = []
const FAIL = []

function d1(sql, remote = false) {
  const isLocal = BASE.includes('127.0.0.1') || BASE.includes('localhost')
  if (!LOCAL_D1) return
  if (!remote && !isLocal) return
  const flag = remote ? '--remote' : '--local'
  const wranglerJs = path.join(PROJECT, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  execSync(`node "${wranglerJs}" d1 execute propertypros-db ${flag} --command "${sql.replace(/"/g, '\\"')}"`, {
    cwd: PROJECT,
    stdio: 'pipe',
    shell: true,
  })
}

function grantRealtorSub(userId) {
  const id = randomUUID()
  const end = new Date(Date.now() + 30 * 86400000).toISOString()
  const remote = !BASE.includes('127.0.0.1') && !BASE.includes('localhost')
  d1(`INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, updated_at) VALUES ('${id}', '${userId}', 'realtor_monthly', 'cus_stub', 'sub_stub_smoke', 'active', '${end}', 0, '${end}') ON CONFLICT(user_id) DO UPDATE SET status='active', current_period_end='${end}', updated_at='${end}'`, remote)
}

function grantRealtorVerified(userId) {
  const id = randomUUID()
  const now = new Date().toISOString()
  const remote = !BASE.includes('127.0.0.1') && !BASE.includes('localhost')
  d1(`INSERT INTO pro_verifications (id, user_id, tier, status, submitted_at, reviewed_at) VALUES ('${id}', '${userId}', 1, 'approved', '${now}', '${now}') ON CONFLICT(user_id) DO UPDATE SET status='approved', reviewed_at='${now}'`, remote)
}

function ok(name, detail = '') { PASS.push({ name, detail }); console.log(`✓ ${name}${detail ? ' — ' + detail : ''}`) }
function bad(name, detail = '') { FAIL.push({ name, detail }); console.error(`✗ ${name}${detail ? ' — ' + detail : ''}`) }

class Client {
  constructor() { this.cookie = '' }
  async req(method, path, body) {
    const headers = { Accept: 'application/json' }
    if (body) headers['Content-Type'] = 'application/json'
    if (this.cookie) headers.Cookie = this.cookie
    const res = await fetch(BASE + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    })
    const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const c of set) {
      const m = String(c).match(/pp_session=([^;]+)/)
      if (m) this.cookie = `pp_session=${m[1]}`
    }
    if (!this.cookie) {
      const legacy = res.headers.get('set-cookie')
      if (legacy) {
        const m = legacy.match(/pp_session=([^;]+)/)
        if (m) this.cookie = `pp_session=${m[1]}`
      }
    }
    let data = null
    const text = await res.text()
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    return { status: res.status, data }
  }
}

async function register(client, role, email, extra = {}) {
  return client.req('POST', '/api/auth/register', {
    role, email, password: 'SmokeTest1!', full_name: `Smoke ${role}`,
    ...extra,
  })
}

async function main() {
  console.log(`\nSmoke test → ${BASE}\n`)

  // 0. Health
  try {
    const h = await fetch(BASE + '/api/health')
    if (h.ok) ok('Health', String(h.status))
    else bad('Health', String(h.status))
  } catch (e) { bad('Health', e.message); return report() }

  const realtor = new Client()
  const pro = new Client()
  const hw = new Client()
  const admin = new Client()

  const realtorEmail = `smoke.rt.${ts}@example.com`
  const proEmail = `smoke.pro.${ts}@example.com`
  const hwEmail = `smoke.hw.${ts}@example.com`

  // 1. Register realtor
  let r = await register(realtor, 'realtor', realtorEmail, { brokerage: 'Smoke KW' })
  if (r.status !== 201) { bad('Register realtor', `${r.status} ${JSON.stringify(r.data)}`); return report() }
  const realtorId = r.data.user.id
  ok('Register realtor', realtorEmail)
  await sleep(1500)

  // 2. Referrals — link + dashboard (no subscription required)
  r = await realtor.req('GET', '/api/referrals/link')
  if (r.status !== 200 || !r.data.url) { bad('Referrals link', `${r.status}`) }
  else {
    ok('Referrals link', r.data.code)
    const refMatch = r.data.url.match(/[?&]ref=([^&]+)/)
    var refCode = refMatch ? decodeURIComponent(refMatch[1]) : r.data.code
  }

  r = await realtor.req('GET', '/api/referrals/dashboard')
  if (r.status !== 200 || !r.data.stats) bad('Referrals dashboard', `${r.status}`)
  else ok('Referrals dashboard', `total=${r.data.stats.total}`)

  // 3. Register pro + preferred contractors
  r = await register(pro, 'pro', proEmail, {
    business_name: 'Smoke Plumbing', categories: ['Plumbing'], service_area_zip: '02903',
  })
  if (r.status !== 201) { bad('Register pro', `${r.status}`) }
  else {
    ok('Register pro', proEmail)
    const proId = r.data.user.id
    try { d1(`UPDATE pro_profiles SET visibility = 'hidden' WHERE user_id = '${proId}'`) } catch { /* name filter also excludes it */ }
    r = await realtor.req('POST', `/api/preferred-contractors/${proId}`, { note: 'Trusted' })
    if (r.status !== 201 && r.status !== 200) bad('Add preferred contractor', `${r.status} ${JSON.stringify(r.data)}`)
    else ok('Add preferred contractor')
    await sleep(300)
    r = await realtor.req('GET', '/api/preferred-contractors')
    const found = (r.data?.contractors || []).some((c) => c.pro_id === proId)
    if (found) ok('List preferred contractors', 'pro on shortlist')
    else bad('List preferred contractors', 'pro missing')
    r = await realtor.req('DELETE', `/api/preferred-contractors/${proId}`)
    if (r.status === 200) ok('Remove preferred contractor')
    else bad('Remove preferred contractor', `${r.status}`)
    r = await realtor.req('GET', '/api/preferred-contractors')
    const gone = !(r.data?.contractors || []).some((c) => c.pro_id === proId)
    if (gone) ok('Preferred contractor removed from list')
    else bad('Preferred contractor removed from list', 'still present')
  }

  // 4. Referral signup + activation
  await sleep(1500)
  r = await register(hw, 'homeowner', hwEmail, { referral_code: refCode, address: '02903, RI' })
  if (r.status !== 201) { bad('Homeowner signup with ref', `${r.status}`) }
  else ok('Homeowner signup with ref')

  r = await hw.req('POST', '/api/projects', {
    title: 'Smoke test repair', description: 'Fix leak', category: 'Plumbing',
    address: '123 Test St, Providence RI 02903',
  })
  if (r.status !== 201) bad('Homeowner first project', `${r.status} ${JSON.stringify(r.data)}`)
  else ok('Homeowner first project')

  r = await realtor.req('GET', '/api/referrals/dashboard')
  const active = r.data?.stats?.active ?? 0
  const refs = r.data?.referrals || []
  const activated = refs.some((x) => x.status === 'active')
  if (activated || active >= 1) ok('Referral activated', `active=${active}`)
  else bad('Referral activated', `active=${active}, refs=${refs.length}`)

  // 5. Admin global search — bootstrap admin if needed, or login existing
  const bootRes = await fetch(BASE + '/api/auth/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: process.env.BOOTSTRAP_SECRET || '',
      email: `smoke.admin.${ts}@example.com`,
      password: 'SmokeTest1!',
    }),
  })
  const bootData = await bootRes.json().catch(() => ({}))
  let adminEmail = `smoke.admin.${ts}@example.com`
  if (bootRes.status === 201) {
    ok('Bootstrap admin', adminEmail)
    r = await admin.req('POST', '/api/auth/login', { email: adminEmail, password: 'SmokeTest1!' })
  } else if (bootRes.status === 409) {
    // DB already has users — try registering won't work for admin; use /api/admin/search unauthenticated should 401
    // Query me endpoint won't work. Insert-less: login with first admin unknown — skip or use D1.
    adminEmail = null
  }

  if (adminEmail) {
    r = await admin.req('GET', `/api/admin/search?q=${encodeURIComponent(realtorEmail.split('@')[0])}`)
    if (r.status === 200 && (r.data.users?.length || r.data.projects?.length)) {
      ok('Admin global search', `users=${r.data.users?.length ?? 0}`)
    } else if (r.status === 200) {
      ok('Admin global search', 'empty but 200')
    } else bad('Admin global search', `${r.status}`)
  } else {
    r = await realtor.req('GET', '/api/admin/search?q=test')
    if (r.status === 403 || r.status === 401) ok('Admin search gated', `${r.status}`)
    else bad('Admin search gated', `expected 401/403, got ${r.status}`)
    // Try production-style: login if SMOKE_ADMIN_EMAIL set
    if (process.env.SMOKE_ADMIN_EMAIL && process.env.SMOKE_ADMIN_PASSWORD) {
      r = await admin.req('POST', '/api/auth/login', {
        email: process.env.SMOKE_ADMIN_EMAIL, password: process.env.SMOKE_ADMIN_PASSWORD,
      })
      if (r.status === 200) {
        r = await admin.req('GET', `/api/admin/search?q=${encodeURIComponent('smoke')}`)
        if (r.status === 200) ok('Admin global search (existing admin)', `users=${r.data.users?.length ?? 0}`)
        else bad('Admin global search (existing admin)', `${r.status}`)
      }
    } else {
      console.log('  (admin search on populated DB skipped — set SMOKE_ADMIN_EMAIL/PASSWORD to test live)')
    }
  }

  // 6. Portal (needs active subscription + verification — granted via D1 for smoke runs)
  try {
    grantRealtorSub(realtorId)
    grantRealtorVerified(realtorId)
  } catch (e) {
    console.log('  (portal setup skipped — could not grant sub/verification via D1: ' + e.message + ')')
  }
  r = await realtor.req('POST', '/api/transactions', {
    property_address: '456 Portal Test Ln, Providence RI',
    side: 'buyer',
  })
  if (r.status === 201 || r.status === 200) {
    const txId = r.data.id || r.data.transaction?.id
    ok('Create transaction', txId)
    r = await realtor.req('POST', `/api/transactions/${txId}/portal-link`)
    if (r.status === 200 && r.data.url) {
      ok('Portal link created', r.data.expires_at ? 'has expiry' : '')
      const token = new URL(r.data.url, BASE).searchParams.get('token')
      const pub = await fetch(BASE + `/api/portal/${token}`)
      if (pub.status === 200) ok('Portal token valid', '200')
      else bad('Portal token valid', `${pub.status}`)
      const inv = await fetch(BASE + '/api/portal/invalid-token-smoke')
      if (inv.status === 404) ok('Portal invalid token', '404')
      else bad('Portal invalid token', `${inv.status}`)
      // Expire the token in D1 and confirm 410
      if (LOCAL_D1) {
        try {
          const past = new Date(Date.now() - 86400000).toISOString()
          const remote = !BASE.includes('127.0.0.1') && !BASE.includes('localhost')
          d1(`UPDATE portal_tokens SET expires_at='${past}' WHERE transaction_id='${txId}'`, remote)
          const exp = await fetch(BASE + `/api/portal/${token}`)
          if (exp.status === 410) ok('Portal expired token', '410')
          else bad('Portal expired token', `${exp.status}`)
        } catch (e) { bad('Portal expired token', e.message) }
      }
    } else bad('Portal link', `${r.status}`)
  } else if (r.status === 402) {
    bad('Create transaction', 'subscription still inactive after grant')
  } else {
    bad('Create transaction', `${r.status} ${JSON.stringify(r.data)}`)
  }

  report()
}

function report() {
  console.log(`\n── Results: ${PASS.length} passed, ${FAIL.length} failed ──\n`)
  if (FAIL.length) {
    for (const f of FAIL) console.error(`  FAIL: ${f.name} — ${f.detail}`)
    process.exit(1)
  }
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
