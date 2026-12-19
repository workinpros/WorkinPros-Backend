import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { shapeJunkItForViewer } from './services/junkIt'

const here = path.dirname(fileURLToPath(import.meta.url))
const routes = readFileSync(path.join(here, 'routes/junkIt.ts'), 'utf8')

function block(start: string, end: string): string {
  const a = routes.indexOf(start)
  const b = routes.indexOf(end, a + start.length)
  assert.ok(a >= 0 && b > a, `${start} block`)
  return routes.slice(a, b)
}

test('a pro can only express interest; accept never assigns the job', () => {
  const interest = block('async function expressInterest', '// POST /api/junk-it/:id/interest')
  assert.doesNotMatch(interest, /acceptJunkItTx/)
  assert.match(interest, /addJunkItInterest\(/)
  assert.match(interest, /findOrCreateConversation\(/)
  assert.match(interest, /'junk_it_interest'/)
  const accept = block("'/junk-it/:id/accept'", ')\n')
  assert.match(accept, /requireRole\('pro'\)/)
  const acceptRoute = block("'/junk-it/:id/accept',", '// GET /api/junk-it/:id/interests')
  assert.match(acceptRoute, /expressInterest/)
  assert.doesNotMatch(acceptRoute, /acceptJunkItTx/)
})

test('only the homeowner assigns the job, and only to an interested pro', () => {
  const choose = block("'/junk-it/:id/choose'", '// POST /api/junk-it/:id/cancel')
  assert.match(choose, /requireRole\('homeowner', 'realtor'\)/) // #141: realtors own Junk It jobs too
  assert.match(choose, /existing\.owner_id !== ownerId/)
  assert.match(choose, /getJunkItInterest\(c\.env\.DB, id, proId\)/)
  assert.match(choose, /if \(!interest\)/)
  assert.ok(choose.indexOf('if (!interest)') < choose.indexOf('acceptJunkItTx('))
  assert.match(choose, /'junk_it_chosen'/)
  assert.match(choose, /'junk_it_not_chosen'/)
  assert.equal((routes.match(/acceptJunkItTx\(/g) || []).length, 1)
  const list = block("'/junk-it/:id/interests'", '// POST /api/junk-it/:id/choose')
  assert.match(list, /requireRole\('homeowner', 'realtor'\)/) // #141
  assert.match(list, /row\.owner_id !== c\.get\('userId'\)/)
})

test('an interested pro gets the chat but not the address before being chosen', () => {
  const row = {
    id: 'j1', owner_id: 'owner-1', pro_id: null, status: 'active',
    description: 'Couch', photo_keys: '["a"]', address: '12 Main St, Providence, RI 02908',
    lat: 1, lng: 1, access: null, stairs: 0, heavy: 0, quantity: null,
    created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
    expires_at: '2099-01-01T00:00:00Z', accepted_at: null, completed_at: null, cancelled_at: null,
  }
  const pro = shapeJunkItForViewer(row as any, { id: 'pro-a', role: 'pro' }, { interested: true, interest_conversation_id: 'c1' })
  assert.equal(pro.i_interested, true)
  assert.equal(pro.conversation_id, 'c1')
  assert.equal(pro.address, null)
  assert.equal(pro.status, 'active')
  const owner = shapeJunkItForViewer(row as any, { id: 'owner-1', role: 'homeowner' }, { interest_count: 2 })
  assert.equal(owner.interest_count, 2)
  assert.equal(owner.i_interested, undefined)
})
