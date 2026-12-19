import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOC_SEND_DAILY_DISTINCT_CAP, docSendRecipientAllowed, recordDocSendRecipient,
} from './services/docSendCap'

// In-memory stand-in for doc_send_recipients.
function fakeDb() {
  const rows = new Set<string>()
  const key = (p: string, e: string, d: string) => `${p}|${e}|${d}`
  const db: any = {
    prepare(sql: string) {
      let bound: any[] = []
      const stmt: any = {
        bind(...args: any[]) { bound = args; return stmt },
        async first() {
          if (sql.includes('SELECT 1 AS x FROM doc_send_recipients')) {
            return rows.has(key(bound[0], bound[1], bound[2])) ? { x: 1 } : null
          }
          if (sql.includes('SELECT COUNT(*) AS n FROM doc_send_recipients')) {
            let n = 0
            for (const r of rows) if (r.startsWith(`${bound[0]}|`) && r.endsWith(`|${bound[1]}`)) n++
            return { n }
          }
          return null
        },
        async run() {
          if (sql.includes('INSERT OR IGNORE INTO doc_send_recipients')) {
            rows.add(key(bound[0], bound[1], bound[2]))
            return { meta: { changes: 1 } }
          }
          return { meta: { changes: 0 } }
        },
      }
      return stmt
    },
  }
  return { db, rows }
}

const DAY = '2026-12-19'
const PRO = 'pro-1'

test('#69: the approved cap is 50 different outside addresses per day', () => {
  assert.equal(DOC_SEND_DAILY_DISTINCT_CAP, 50)
})

test('#69: the 50th distinct address is allowed, the 51st is refused', async () => {
  const { db } = fakeDb()
  for (let i = 1; i <= 50; i++) {
    const email = `customer${i}@example.com`
    assert.equal(await docSendRecipientAllowed(db, PRO, email, DAY), true, `address ${i} allowed`)
    await recordDocSendRecipient(db, PRO, email, DAY)
  }
  assert.equal(await docSendRecipientAllowed(db, PRO, 'customer51@example.com', DAY), false)
})

test('#69: a repeat send to an address already counted today stays allowed at the cap', async () => {
  const { db } = fakeDb()
  for (let i = 1; i <= 50; i++) await recordDocSendRecipient(db, PRO, `c${i}@example.com`, DAY)
  assert.equal(await docSendRecipientAllowed(db, PRO, 'c1@example.com', DAY), true)
  assert.equal(await docSendRecipientAllowed(db, PRO, 'new@example.com', DAY), false)
})

test('#69: a new day and a different Pro each get a fresh allowance', async () => {
  const { db } = fakeDb()
  for (let i = 1; i <= 50; i++) await recordDocSendRecipient(db, PRO, `c${i}@example.com`, DAY)
  assert.equal(await docSendRecipientAllowed(db, PRO, 'new@example.com', '2026-12-20'), true)
  assert.equal(await docSendRecipientAllowed(db, 'pro-2', 'new@example.com', DAY), true)
})

test('#69: the send route enforces the cap before sending and records after', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'routes/documents.ts'), 'utf8')
  assert.match(src, /from '..\/services\/docSendCap'/)
  assert.match(src, /doc_send_daily_cap/)
  const check = src.indexOf('docSendRecipientAllowed')
  const claim = src.indexOf('sentClaim')
  assert.ok(check > 0 && claim > check, 'cap is checked before the send claim')
  const record = src.indexOf('recordDocSendRecipient', claim)
  assert.ok(record > claim, 'recipient is recorded after a successful send')
})

test('#69: migration 0115 creates the recipients table', () => {
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'db/migrations/0115_doc_send_recipients.sql'), 'utf8')
  assert.match(sql, /CREATE TABLE IF NOT EXISTS doc_send_recipients/)
  assert.match(sql, /PRIMARY KEY \(pro_id, recipient_email, day\)/)
})
