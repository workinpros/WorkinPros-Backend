import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { updateProject, updateQuickJob, updateRealtorConsultStatus } from './db/queries'

function fakeDb(changes: number): { db: D1Database; sql: string; args: unknown[] } {
  const captured = { sql: '', args: [] as unknown[] }
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              captured.sql = sql
              captured.args = args
              return { meta: { changes } }
            },
          }
        },
      }
    },
  }
  return { db: db as unknown as D1Database, get sql() { return captured.sql }, get args() { return captured.args } }
}

test('updateProject only writes an open project owned by the caller', async () => {
  const open = fakeDb(1)
  assert.equal(
    await updateProject(open.db, 'project-1', 'owner-1', { title: 'Kitchen' }),
    true,
  )
  assert.match(open.sql, /owner_id = \?/)
  assert.match(open.sql, /status IN \('open', 'quoted'\)/)
  assert.equal(open.args.at(-2), 'project-1')
  assert.equal(open.args.at(-1), 'owner-1')

  const booked = fakeDb(0)
  assert.equal(
    await updateProject(booked.db, 'project-1', 'owner-1', { title: 'Kitchen' }),
    false,
  )

  const empty = fakeDb(1)
  assert.equal(await updateProject(empty.db, 'project-1', 'owner-1', {}), true)
  assert.equal(empty.sql, '')
})

test('updateQuickJob only writes an open job owned by the caller', async () => {
  const open = fakeDb(1)
  assert.equal(
    await updateQuickJob(open.db, 'job-1', 'owner-1', { description: 'Haul it' }),
    true,
  )
  assert.match(open.sql, /owner_id = \? AND status = 'open'/)
  assert.equal(open.args.at(-2), 'job-1')
  assert.equal(open.args.at(-1), 'owner-1')

  const awarded = fakeDb(0)
  assert.equal(
    await updateQuickJob(awarded.db, 'job-1', 'owner-1', { description: 'Haul it' }),
    false,
  )
})

test('updateRealtorConsultStatus only resolves a pending request for that realtor', async () => {
  const pending = fakeDb(1)
  assert.equal(
    await updateRealtorConsultStatus(pending.db, 'consult-1', 'realtor-1', 'accepted'),
    true,
  )
  assert.match(pending.sql, /realtor_id = \? AND status = 'pending'/)
  assert.equal(pending.args.at(-2), 'consult-1')
  assert.equal(pending.args.at(-1), 'realtor-1')

  const resolved = fakeDb(0)
  assert.equal(
    await updateRealtorConsultStatus(resolved.db, 'consult-1', 'realtor-1', 'declined'),
    false,
  )
  assert.equal(
    await updateRealtorConsultStatus(resolved.db, 'consult-1', 'realtor-1', 'booked'),
    false,
  )
})
