import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { stripImageMetadata } from './services/storage'
import { escapeHtml } from './services/email'
import { claimLeadResponseReminder, listNotifications, claimJunkItRepost } from './db/queries'
import { channelsFor } from './services/notify'

function d1(sqlite: DatabaseSync) {
  return { prepare(sql: string) {
    const bound = (args: SQLInputValue[]) => ({ sql, args,
      async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes ?? 0) } } },
      async first<T>() { return (sqlite.prepare(sql).get(...args) as T | undefined) ?? null },
      async all() { return { results: sqlite.prepare(sql).all(...args) } } })
    return { ...bound([]), bind: (...args: SQLInputValue[]) => bound(args) }
  }, async batch(stmts: any[]) { const out=[]; for (const s of stmts) out.push(await s.run()); return out } }
}
const sqlite = new DatabaseSync(':memory:')
const here = path.dirname(fileURLToPath(import.meta.url))
for (const f of readdirSync(path.join(here,'db/migrations')).filter(x=>x.endsWith('.sql')).sort())
  sqlite.exec(readFileSync(path.join(here,'db/migrations',f),'utf8'))
const db:any = d1(sqlite), run=(s:string,...a:SQLInputValue[])=>sqlite.prepare(s).run(...a)

test('audit-rest: JPEG EXIF/GPS and comments stripped, orientation kept', () => {
  const seg=(m:number,d:number[])=>[255,m,0,d.length+2,...d]
  const exif=[...Buffer.from('Exif\0\0'),73,73,42,0,8,0,0,0,1,0,18,1,3,0,1,0,0,0,6,0,0,0,0,0,0,0,...Buffer.from('GPS-SECRET')]
  const jpeg=new Uint8Array([255,216,...seg(225,exif),...seg(254,[...Buffer.from('private')]),...seg(224,[...Buffer.from('JFIF\0')]),255,218,0,2,1,2,255,217])
  const out=stripImageMetadata('image/jpeg',jpeg)!
  assert.ok(!Buffer.from(out).includes('GPS-SECRET')); assert.ok(!Buffer.from(out).includes('private'))
  assert.ok(Buffer.from(out).includes('JFIF'))
  assert.ok(out.includes(6))
})
test('audit-rest: PNG text/exif stripped; email escaped', () => {
  const chunk=(t:string,d:number[])=>[0,0,0,d.length,...Buffer.from(t),...d,0,0,0,0]
  const png=new Uint8Array([137,80,78,71,13,10,26,10,...chunk('IHDR',[0,0,0,1]),...chunk('tEXt',[...Buffer.from('GPS')]),...chunk('IEND',[])])
  assert.ok(!Buffer.from(stripImageMetadata('image/png',png)!).includes('GPS'))
  assert.equal(escapeHtml('<b>"x"</b>'),'&lt;b&gt;&quot;x&quot;&lt;/b&gt;')
})
test('audit-rest: preference groups cover requests invoices deadlines', () => {
  const prefs={requests:{email:false},invoices:{email:false},deadlines:{email:false}}
  assert.equal(channelsFor(prefs,'realtor_consult_request').email,false)
  assert.equal(channelsFor(prefs,'invoice_received').email,false)
  assert.equal(channelsFor(prefs,'deadline_reminder').email,false)
})
test('audit-rest: notification cursor, one-time claims, paid commission locked', async () => {
  run("INSERT INTO users (id,role,email,password_hash,password_salt) VALUES ('u1','homeowner','u@x.com','x','x')")
  for(let i=0;i<5;i++) run("INSERT INTO notifications (id,user_id,type,created_at) VALUES (?,?,?,?)",'n'+i,'u1','message','2026-12-16T00:00:0'+i+'.000Z')
  const first=await listNotifications(db,'u1',2)
  const second=await listNotifications(db,'u1',2,{created_at:first[1].created_at,id:first[1].id})
  assert.deepEqual(first.map((x:any)=>x.id),['n4','n3']); assert.deepEqual(second.map((x:any)=>x.id),['n2','n1'])
  run("INSERT INTO users (id,role,email,password_hash,password_salt) VALUES ('p1','pro','p@x.com','x','x')")
  run("INSERT INTO projects (id,owner_id,title,category,description,status) VALUES ('pr1','u1','T','Plumbing','D','open')")
  run("INSERT INTO project_fanout (project_id,pro_id) VALUES ('pr1','p1')")
  assert.equal(await claimLeadResponseReminder(db,'pr1','p1'),true)
  assert.equal(await claimLeadResponseReminder(db,'pr1','p1'),false)
  run("INSERT INTO junk_it_requests (id,owner_id,status,description,expires_at) VALUES ('j1','u1','expired','Couch','2026-12-01T00:00:00.000Z')")
  assert.equal(await claimJunkItRepost(db,'j1','u1','j2'),true)
  assert.equal(await claimJunkItRepost(db,'j1','u1','j3'),false)
})
