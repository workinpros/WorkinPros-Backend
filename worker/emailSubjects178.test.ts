import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conversationPageUrl, emailSubjectFor } from './services/notify'

const env = { PUBLIC_ORIGIN: 'https://www.workinpros.com' } as any

test('#178: email subjects are specific, never a bare WorkinPros', () => {
  assert.equal(emailSubjectFor('new_project', {}), 'New project nearby')
  assert.equal(emailSubjectFor('new_quick_job', {}), 'New Quick Job nearby')
  assert.equal(emailSubjectFor('lead_response_reminder', {}), 'Lead still open')
  assert.equal(emailSubjectFor('message_received', { sender_name: 'Sam' }), 'New message from Sam')
  assert.equal(emailSubjectFor('totally_unknown_type', {}), 'Your WorkinPros update')
  for (const t of ['new_project', 'booking_confirmed', 'quote_received', 'review_request']) {
    assert.notEqual(emailSubjectFor(t, {}), 'WorkinPros')
  }
})

test('#178: the message email deep-links to the conversation', () => {
  assert.equal(
    conversationPageUrl(env, 'homeowner', 'conv-123'),
    'https://www.workinpros.com/property-owner-messages?c=conv-123',
  )
  assert.equal(
    conversationPageUrl(env, 'pro', 'conv-123'),
    'https://www.workinpros.com/messages?c=conv-123',
  )
  assert.equal(
    conversationPageUrl(env, 'realtor', 'a b&c'),
    'https://www.workinpros.com/realtor-messages?c=a%20b%26c',
  )
  // No id: the plain messages page, exactly as before.
  assert.equal(
    conversationPageUrl(env, 'pro', undefined),
    'https://www.workinpros.com/messages',
  )
  assert.equal(
    conversationPageUrl(env, 'pro', ''),
    'https://www.workinpros.com/messages',
  )
})
