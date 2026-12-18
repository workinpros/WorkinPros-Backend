import assert from 'node:assert/strict'
import test from 'node:test'
import { accountCanLogin, pickAccountFromSiblings } from './pickLoginAccount'

test('a single usable account wins', () => {
  const pro = { id: 'p', role: 'pro', status: 'active' }
  assert.equal(pickAccountFromSiblings([pro])?.id, 'p')
})

test('the last active account is preferred over the default owner role', () => {
  const owner = { id: 'o', role: 'homeowner', status: 'active' }
  const pro = { id: 'p', role: 'pro', status: 'active' }
  assert.equal(pickAccountFromSiblings([owner, pro], { lastUserId: 'p' })?.id, 'p')
  assert.equal(pickAccountFromSiblings([owner, pro])?.id, 'o')
})

test('an explicit role still wins when that account exists', () => {
  const owner = { id: 'o', role: 'homeowner', status: 'active' }
  const realtor = { id: 'r', role: 'realtor', status: 'active' }
  assert.equal(pickAccountFromSiblings([owner, realtor], { preferRole: 'realtor', lastUserId: 'o' })?.id, 'r')
})

test('banned and suspended rows are skipped, then an available role is used', () => {
  const banned = { id: 'b', role: 'pro', status: 'banned' }
  const owner = { id: 'o', role: 'homeowner', status: 'active' }
  assert.equal(accountCanLogin(banned), false)
  assert.equal(pickAccountFromSiblings([banned, owner], { lastUserId: 'b' })?.id, 'o')
  assert.equal(pickAccountFromSiblings([banned]), null)
})
