// #159: the conversation list must carry the last message's attachment
// fields (last_attachment_key / _mime / _name) so a media-only last
// message shows its word in the app list instead of "No messages yet".
import assert from 'node:assert/strict'
import test from 'node:test'
import type { D1Database } from '@cloudflare/workers-types'
import { listConversations } from './db/queries'

function capturingDb(captured: { sql?: string }, rows: any[]): D1Database {
  return {
    prepare(sql: string) {
      captured.sql = sql
      return {
        bind(..._args: unknown[]) {
          return {
            async all() { return { results: rows } },
          }
        },
      }
    },
  } as unknown as D1Database
}

test('listConversations selects the last message attachment fields', async () => {
  const captured: { sql?: string } = {}
  const row = {
    id: 'conv-1', last_body: '',
    last_attachment_key: 'chat/a.jpg', last_attachment_mime: 'image/jpeg', last_attachment_name: 'a.jpg',
  }
  const rows = await listConversations(capturingDb(captured, [row]), 'user-1')
  assert.deepEqual(rows, [row])
  const sql = captured.sql ?? ''
  assert.match(sql, /attachment_key FROM messages[\s\S]*AS last_attachment_key/)
  assert.match(sql, /attachment_mime FROM messages[\s\S]*AS last_attachment_mime/)
  assert.match(sql, /attachment_name FROM messages[\s\S]*AS last_attachment_name/)
  // The last-body subquery is unchanged and still first.
  assert.match(sql, /body FROM messages[\s\S]*AS last_body/)
})
