import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { conversationProjectVisible, resolveConversationContext } from './db/queries'

type Row = Record<string, unknown> | null

function fakeDb(rows: (sql: string, args: unknown[]) => Row): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              return rows(sql, args)
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

test('resolveConversationContext rejects another user project id', async () => {
  const db = fakeDb((sql) => {
    if (sql.includes('FROM projects')) return { owner_id: 'owner-b' }
    return null
  })
  const res = await resolveConversationContext(db, 'owner-a', 'pro-1', 'project-b', null)
  assert.deepEqual(res, { error: 'That project is not shared with you.', status: 403 })
})

test('resolveConversationContext allows the owner to attach their own project', async () => {
  const db = fakeDb((sql) => {
    if (sql.includes('FROM projects')) return { owner_id: 'owner-a' }
    return null
  })
  const res = await resolveConversationContext(db, 'owner-a', 'pro-1', 'project-a', null)
  assert.deepEqual(res, { projectId: 'project-a', bookingId: null })
})

test('resolveConversationContext rejects a booking that is not between the two people', async () => {
  const db = fakeDb((sql) => {
    if (sql.includes('FROM bookings')) return { homeowner_id: 'owner-b', pro_id: 'pro-9' }
    return null
  })
  const res = await resolveConversationContext(db, 'owner-a', 'pro-1', null, 'booking-b')
  assert.deepEqual(res, { error: 'That booking is not between these people.', status: 403 })
})

test('resolveConversationContext accepts a booking between the two participants', async () => {
  const db = fakeDb((sql) => {
    if (sql.includes('FROM bookings')) return { homeowner_id: 'owner-a', pro_id: 'pro-1' }
    return null
  })
  const res = await resolveConversationContext(db, 'owner-a', 'pro-1', null, 'booking-a')
  assert.deepEqual(res, { projectId: null, bookingId: 'booking-a' })
})

test('conversationProjectVisible hides a foreign project budget', async () => {
  const db = fakeDb(() => ({ owner_id: 'owner-c' }))
  const visible = await conversationProjectVisible(
    db,
    { participant_a: 'owner-a', participant_b: 'pro-1' },
    'owner-a',
    'project-c',
  )
  assert.equal(visible, false)
})

test('conversationProjectVisible shows the owner their own project', async () => {
  const db = fakeDb((sql) => (sql.includes('FROM projects') ? { owner_id: 'owner-a' } : null))
  const visible = await conversationProjectVisible(
    db,
    { participant_a: 'owner-a', participant_b: 'pro-1' },
    'owner-a',
    'project-a',
  )
  assert.equal(visible, true)
})
