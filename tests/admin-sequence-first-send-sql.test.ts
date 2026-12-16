import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
async function fixture() {
  const db = new PGlite()
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create table buyers(id uuid primary key, auth_user_id uuid, is_admin boolean, is_active boolean, name text, email text, phone text);
    create table leads(id uuid primary key, assigned_to uuid, assigned_to_member uuid, archived boolean, sms_opted_out boolean, name text, phone text, language text, contract_closed boolean default false);
    create table sequences(id uuid primary key, buyer_id uuid, mode text, enabled boolean);
    create table sequence_steps(id uuid primary key, sequence_id uuid, step_order int, step_type text, delay_hours int, template_id uuid, custom_body text);
    create table templates(id uuid primary key, buyer_id uuid, is_system boolean, type text, name text, body text);
    create table sequence_enrollments(id uuid primary key default gen_random_uuid(),sequence_id uuid,lead_id uuid,buyer_id uuid,status text);
    create table ai_sequence_suppressions(buyer_id uuid,lead_id uuid,reason text);
    create table whatsapp_messages(id uuid primary key default gen_random_uuid(),buyer_id uuid,lead_id uuid,direction text,from_phone text,to_phone text,body text,wa_message_id text unique,status text,sent_at timestamptz default now());
    create table sms_messages(id uuid primary key default gen_random_uuid(),lead_id uuid,direction text,created_at timestamptz default now());
    create table follow_ups(id uuid primary key default gen_random_uuid(),lead_id uuid,buyer_id uuid,type text,description text,completed_at timestamptz);
    insert into buyers values('${id(1)}','${id(11)}',false,true,'Producer','fixture@example.invalid','15555550100'),('${id(2)}','${id(12)}',true,true,'Admin',null,null);
    insert into leads values('${id(3)}','${id(1)}',null,false,false,'Contact','15555550101','pt');
    insert into sequences values('${id(4)}','${id(1)}','legacy',true);
    insert into sequence_steps values('${id(5)}','${id(4)}',0,'send_template',0,'${id(6)}',null);
    insert into templates values('${id(6)}','${id(1)}',false,'whatsapp','Welcome','Hello {nome}');
    insert into whatsapp_messages(buyer_id,lead_id,direction,body,sent_at) values('${id(1)}','${id(3)}','in','Private original','2026-01-01T00:00:00Z');
    insert into ai_sequence_suppressions values('${id(1)}','${id(3)}','replied');
  `)
  await db.exec(readFileSync('supabase/migrations/083_admin_sequence_first_send.sql', 'utf8'))
  const q = async (sql: string, args: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, args)).rows
  const snapshot = async () => (await q('select admin_first_send_snapshot($1,$2,$3,$4) s', [id(12),id(1),id(3),id(4)]))[0].s
  const claim = async (s: unknown, operation = id(7), ack: string | null = '2026-01-01T00:00:00Z') => (await q('select claim_admin_first_send($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ok', [id(12),id(1),id(3),id(4),operation,s,'Hello Contact','15555550100','15555550101',ack]))[0].ok
  return { db,q,snapshot,claim }
}
test('ledger atomically claims once, persists receipt once and preserves inbound/suppression/enrollment', async () => {
  const f = await fixture()
  try {
    const s = await f.snapshot()
    const results = await Promise.all([f.claim(s),f.claim(s,id(8))])
    assert.equal(results.filter(Boolean).length,1)
    assert.equal(await f.claim(s),false)
    assert.equal((await f.q('select count(*)::int n from sequence_enrollments'))[0].n,0)
    assert.equal((await f.q('select reason from ai_sequence_suppressions'))[0].reason,'replied')
    for(let i=0;i<2;i++) assert.equal((await f.q('select finish_admin_first_send($1,$2) ok',[id(7),'fixture-receipt']))[0].ok,true)
    assert.equal((await f.q("select count(*)::int n from whatsapp_messages where direction='out'"))[0].n,1)
    assert.equal((await f.q("select body from whatsapp_messages where direction='in'"))[0].body,'Private original')
    assert.equal((await f.q('select count(*)::int n from follow_ups'))[0].n,1)
    assert.equal((await f.q('select state from admin_sequence_first_sends'))[0].state,'confirmed')
    await assert.rejects(f.q(`insert into sequence_enrollments(sequence_id,lead_id,buyer_id,status) values($1,$2,$3,'active')`,[id(4),id(3),id(1)]),/first_send_reserved/)
  } finally { await f.db.close() }
})
for(const change of [
  "update leads set sms_opted_out=true", "update leads set archived=true", "update leads set assigned_to_member=gen_random_uuid()",
  "update leads set assigned_to=gen_random_uuid()", "update buyers set is_active=false where is_admin=false",
  "update sequences set mode='ai_until_reply'", "update templates set buyer_id=gen_random_uuid()",
  "update templates set type='email'", "update sequence_steps set delay_hours=1",
  "update sequence_steps set step_type='wait'", "update ai_sequence_suppressions set reason='optout'",
  "update ai_sequence_suppressions set reason='manual'", "update ai_sequence_suppressions set reason='delivery_unknown'",
]) test(`blocked safety state: ${change}`, async () => {
  const f=await fixture(); try { await f.db.exec(change); await assert.rejects(f.snapshot(),/first_send_blocked/); assert.equal((await f.q('select count(*)::int n from admin_sequence_first_sends'))[0].n,0) } finally { await f.db.close() }
})
test('stale content, new reply, missing reply acknowledgment, existing enrollment and non-admin fail closed',async()=>{
  const f=await fixture(); try {
    const s=await f.snapshot()
    await assert.rejects(f.claim(s,id(7),null),/reply_ack_required/)
    await f.db.exec("update templates set body='Edited'")
    await assert.rejects(f.claim(s),/snapshot_changed/)
    const changed=await f.snapshot()
    await f.db.exec("update whatsapp_messages set sent_at='2026-01-02'")
    await assert.rejects(f.claim(changed),/snapshot_changed/)
    await f.db.exec(`insert into sequence_enrollments(sequence_id,lead_id,buyer_id,status) values('${id(4)}','${id(3)}','${id(1)}','stopped')`)
    await assert.rejects(f.snapshot(),/first_send_blocked/)
    await assert.rejects(f.q('select admin_first_send_snapshot($1,$2,$3,$4)',[id(11),id(1),id(3),id(4)]),/admin_required/)
  }finally{await f.db.close()}
})
test('closed contract and disabled sequence stay blocked despite reply acknowledgment',async()=>{
 const f=await fixture();try{
 await f.db.exec('update leads set contract_closed=true');await assert.rejects(f.snapshot(),/first_send_blocked/)
 await f.db.exec('update leads set contract_closed=false;update sequences set enabled=false');await assert.rejects(f.snapshot(),/first_send_blocked/)
 }finally{await f.db.close()}
})
test('ambiguous claimed attempt is never reclaimed even with a new operation id',async()=>{
 const f=await fixture();try{const s=await f.snapshot();assert.equal(await f.claim(s),true);assert.equal(await f.claim(s,id(8)),false);assert.equal((await f.q('select state from admin_sequence_first_sends'))[0].state,'attempting')}finally{await f.db.close()}
})
