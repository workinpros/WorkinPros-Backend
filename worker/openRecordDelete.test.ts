import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { deleteProjectCascade, deleteQuickJobCascade } from './db/queries'

type Call = { sql: string; args: unknown[] }

function fakeDb(projectChanges: number): { db: D1Database; calls: Call[] } {
  const calls: Call[] = []
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return { sql, args }
        },
      }
    },
    async batch(stmts: { sql: string; args: unknown[] }[]) {
      for (const stmt of stmts) calls.push(stmt)
      return stmts.map((stmt) => ({
        meta: {
          changes: stmt.sql.startsWith('DELETE FROM projects') || stmt.sql.startsWith('DELETE FROM quick_jobs')
            ? projectChanges
            : 0,
        },
      }))
    },
  }
  return { db: db as unknown as D1Database, calls }
}

test('deleteProjectCascade refuses a project that is no longer open', async () => {
  const { db, calls } = fakeDb(0)
  const ok = await deleteProjectCascade(db, 'project-1', 'owner-1')
  assert.equal(ok, false)
  assert.match(calls[0].sql, /DELETE FROM quotes/)
  assert.match(calls[0].sql, /status IN \('open', 'quoted'\)/)
  assert.match(calls[1].sql, /DELETE FROM projects WHERE id = \? AND owner_id = \? AND status IN \('open', 'quoted'\)/)
  assert.deepEqual(calls[1].args, ['project-1', 'owner-1'])
})

test('deleteProjectCascade deletes only the still-open owned project', async () => {
  const { db, calls } = fakeDb(1)
  const ok = await deleteProjectCascade(db, 'project-1', 'owner-1')
  assert.equal(ok, true)
  assert.equal(calls.length, 2)
})

test('deleteQuickJobCascade refuses a job that is no longer open', async () => {
  const { db, calls } = fakeDb(0)
  const ok = await deleteQuickJobCascade(db, 'job-1', 'owner-1')
  assert.equal(ok, false)
  assert.match(calls[1].sql, /DELETE FROM quick_jobs WHERE id = \? AND owner_id = \? AND status = 'open'/)
  assert.deepEqual(calls[1].args, ['job-1', 'owner-1'])
})
