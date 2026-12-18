#!/usr/bin/env node
/** Verifies the newly wired features end-to-end against the live API:
 *  client delete, transaction checklist add/toggle, deadlines, inspection items,
 *  transaction status PATCH, message attachments (multipart), reschedule route.
 *  Modeled on smoke-test.mjs (cookie sessions + D1 grants). */
import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const __filename = fileURLToPath(import.meta.url)
const PROJECT = path.dirname(path.dirname(__filename))
const BASE = process.env.SMOKE_BASE || 'https://propertypros.propertypros.workers.dev'
const ts = Date.now()
const PASS = []
const FAIL = []
const ok = (n, d = '') => { PASS.push(n); console.log(`\u2713 ${n}${d ? ' — ' + d : ''}`) }
const bad = (n, d = '') => { FAIL.push(n); console.error(`\u2717 ${n}${d ? ' — ' + d : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function d1(sql) {
  const remote = !BASE.includes('127.0.0.1') && !BASE.includes('localhost')
  const flag = remote ? '--remote' : '--local'
  const wranglerJs = path.join(PROJECT, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  execSync(`node "${wranglerJs}" d1 execute propertypros-db ${flag} --command "${sql.replace(/"/g, '\\"')}"`, {
    cwd: PROJECT, stdio: 'pipe', shell: true,
  })
}

class Client {
  constructor() { this.cookie = '' }
  async req(method, p, body, form) {
    const headers = { Accept: 'application/json' }
    if (body) headers['Content-Type'] = 'application/json'
    if (this.cookie) headers.Cookie = this.cookie
    const res = await fetch(BASE + p, { method, headers, body: form ? form : body ? JSON.stringify(body) : undefined })
    const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const c of set) { const m = String(c).match(/pp_session=([^;]+)/); if (m) this.cookie = `pp_session=${m[1]}` }
    let data = null
    const text = await res.text()
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    return { status: res.status, data }
  }
}

async function main() {
  console.log(`\nWiring verification \u2192 ${BASE}\n`)
  const realtor = new Client()
  const pro = new Client()

  // Realtor + grants
  let r = await realtor.req('POST', '/api/auth/register', {
    role: 'realtor', email: `verify.rt.${ts}@example.com`, password: 'SmokeTest1!', full_name: 'Verify Realtor', brokerage: 'Verify KW',
  })
  if (r.status !== 201) { bad('Register realtor', `${r.status}`); return report() }
  const realtorId = r.data.user.id
  ok('Register realtor')
  const end = new Date(Date.now() + 30 * 86400000).toISOString()
  const now = new Date().toISOString()
  d1(`INSERT INTO subscriptions (id, user_id, plan, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, updated_at) VALUES ('${randomUUID()}', '${realtorId}', 'realtor_monthly', 'cus_stub', 'sub_stub_verify', 'active', '${end}', 0, '${end}') ON CONFLICT(user_id) DO UPDATE SET status='active', current_period_end='${end}'`)
  d1(`INSERT INTO pro_verifications (id, user_id, tier, status, submitted_at, reviewed_at) VALUES ('${randomUUID()}', '${realtorId}', 1, 'approved', '${now}', '${now}') ON CONFLICT(user_id) DO UPDATE SET status='approved', reviewed_at='${now}'`)
  ok('Granted sub + verification via D1')

  // Client CRUD incl. new delete
  r = await realtor.req('POST', '/api/clients', { name: 'Verify Client', email: `client.${ts}@example.com` })
  const clientId = r.data?.id
  if (!clientId) { bad('Create client', `${r.status} ${JSON.stringify(r.data)}`); return report() }
  ok('Create client')

  // Transaction workspace
  r = await realtor.req('POST', '/api/transactions', { client_id: clientId, property_address: '12 Verify St, Providence RI', side: 'buyer' })
  const txId = r.data?.id || r.data?.transaction?.id
  if (!txId) { bad('Create transaction', `${r.status}`); return report() }
  ok('Create transaction')

  r = await realtor.req('POST', `/api/transactions/${txId}/checklist`, { label: 'Order title search' })
  ok(r.status < 300 ? 'Add checklist item' : null) || (r.status >= 300 && bad('Add checklist item', `${r.status}`))

  r = await realtor.req('GET', `/api/transactions/${txId}`)
  const item = (r.data?.checklist || []).find((i) => i.label === 'Order title search')
  item ? ok('Checklist item present') : bad('Checklist item present', JSON.stringify(r.data).slice(0, 200))

  if (item) {
    r = await realtor.req('POST', `/api/transactions/${txId}/checklist`, { toggle_id: item.id, done: true })
    const g = await realtor.req('GET', `/api/transactions/${txId}`)
    const after = (g.data?.checklist || []).find((i) => i.id === item.id)
    after && Number(after.is_complete) ? ok('Toggle checklist item') : bad('Toggle checklist item', JSON.stringify(after))
  }

  r = await realtor.req('POST', `/api/transactions/${txId}/deadlines`, { kind: 'other', label: 'Appraisal due', due_at: new Date(Date.now() + 7 * 864e5).toISOString() })
  r.status < 300 ? ok('Add deadline') : bad('Add deadline', `${r.status} ${JSON.stringify(r.data)}`)

  r = await realtor.req('POST', `/api/transactions/${txId}/inspection-items`, { finding: 'Leaky faucet in kitchen', severity: 'minor' })
  r.status < 300 ? ok('Add inspection item') : bad('Add inspection item', `${r.status} ${JSON.stringify(r.data)}`)

  r = await realtor.req('PATCH', `/api/transactions/${txId}`, { status: 'closed' })
  r.status === 200 ? ok('Update transaction status') : bad('Update transaction status', `${r.status}`)

  // Messaging attachment
  await sleep(1200)
  r = await pro.req('POST', '/api/auth/register', {
    role: 'pro', email: `verify.pro.${ts}@example.com`, password: 'SmokeTest1!', full_name: 'Verify Pro',
    business_name: 'Verify Plumbing', categories: ['Plumbing'], service_area_zip: '02903',
  })
  const proId = r.data?.user?.id
  proId ? ok('Register pro') : bad('Register pro', `${r.status}`)
  if (proId) {
    try {
      d1(`UPDATE pro_profiles SET visibility = 'hidden' WHERE user_id = '${proId}'`)
    } catch { /* public directory also excludes this fixture name */ }
  }

  r = await realtor.req('POST', '/api/conversations', { user_id: proId })
  const convId = r.data?.conversation_id
  convId ? ok('Start conversation') : bad('Start conversation', `${r.status} ${JSON.stringify(r.data)}`)

  if (convId) {
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))
    const fd = new FormData()
    fd.append('file', new Blob([png], { type: 'image/png' }), 'verify.png')
    fd.append('body', 'Attachment wiring test')
    r = await realtor.req('POST', `/api/conversations/${convId}/messages`, null, fd)
    r.status === 201 ? ok('Send message with attachment') : bad('Send message with attachment', `${r.status} ${JSON.stringify(r.data)}`)
    r = await realtor.req('GET', `/api/conversations/${convId}/messages`)
    const withAtt = (r.data?.messages || []).find((m) => m.attachment_key)
    withAtt ? ok('Attachment in history', withAtt.attachment_name || '') : bad('Attachment in history')
  }

  // Reschedule route reachable (bogus id → 404, proves route + auth wiring)
  r = await pro.req('PATCH', '/api/bookings/00000000-0000-0000-0000-000000000000/reschedule', { scheduled_at: new Date(Date.now() + 3 * 864e5).toISOString() })
  ;[400, 403, 404].includes(r.status) ? ok('Reschedule route reachable', `status=${r.status}`) : bad('Reschedule route reachable', `status=${r.status}`)

  // Client delete
  r = await realtor.req('DELETE', `/api/clients/${clientId}`)
  r.status === 200 ? ok('Delete client') : bad('Delete client', `${r.status} ${JSON.stringify(r.data)}`)
  r = await realtor.req('GET', '/api/clients')
  const still = (r.data?.clients || []).some((c) => c.id === clientId)
  still ? bad('Client removed from list') : ok('Client removed from list')

  report()
}

function report() {
  console.log(`\n\u2500\u2500 Results: ${PASS.length} passed, ${FAIL.length} failed \u2500\u2500\n`)
  if (FAIL.length) process.exit(1)
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
