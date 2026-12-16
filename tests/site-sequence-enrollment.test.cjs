/* eslint-disable @typescript-eslint/no-require-imports -- Offline node:test SQL harness. */
const test = require('node:test')
const assert = require('node:assert/strict')
const { PGlite } = require('@electric-sql/pglite')
const { fixtureSql, buyer, stage, intake } = require('./site-sequence-fixture.cjs')
async function fixture() {
 const db = new PGlite()
 await db.exec(fixtureSql())
 const sequence = async (config = {}) => (await db.query(`select * from save_sequence($1,null,$2,$3)`, [buyer, {name:'Fixture',trigger_stage_id:stage,...config},[{delay_hours:0,step_type:'send_template',custom_body:'synthetic'}]])).rows[0]
 const call = async () => (await db.query(intake)).rows[0].r
 return {db, sequence, call}
}
test('site intake atomically enrolls new leads in enabled stage sequences without sending', async () => {
 const {db, sequence, call} = await fixture()
 try {
  const s = await sequence()
  const r = await call()
  const rows = (await db.query('select * from sequence_enrollments where lead_id=$1',[r.lead_id])).rows
  assert.equal(rows.length,1)
  assert.equal(rows[0].sequence_id,s.id)
  assert.equal(rows[0].status,'active')
  assert.equal(rows[0].current_step,0)
  assert.equal(rows[0].last_sent_at,null)
  assert.equal((await db.query('select * from whatsapp_messages')).rows.length,0)
 } finally { await db.close() }
})

test('filters stage/owner/enabled; schedules every legacy first-step delay and one AI in its window', async () => {
 const {db, sequence, call} = await fixture()
 try {
  const first = await sequence()
  const delayed = await sequence()
  await db.query('update sequence_steps set delay_hours=3 where sequence_id=$1',[delayed.id])
  await sequence({enabled:false})
  await sequence({trigger_stage_id:null})
  const empty = await sequence()
  await db.query('delete from sequence_steps where sequence_id=$1',[empty.id])
  const foreign = await sequence()
  await db.exec("insert into buyers(id) values('00000000-0000-4000-8000-000000000099')")
  await db.query("update sequences set buyer_id='00000000-0000-4000-8000-000000000099' where id=$1",[foreign.id])
  const config = {timezone:'UTC',start:'09:00',end:'17:00',days:[1,2,3,4,5]}
  const ai1 = await sequence({mode:'ai_until_reply',ai_config:config})
  const ai2 = await sequence({mode:'ai_until_reply',ai_config:config})
  await db.query('update sequences set enabled=true where id in ($1,$2)',[ai1.id,ai2.id])
  const r = await call()
  const rows = (await db.query('select *,extract(epoch from next_run_at-enrolled_at)::int delay from sequence_enrollments where lead_id=$1',[r.lead_id])).rows
  assert.equal(rows.length,3)
  assert.equal(rows.find(e=>e.sequence_id===first.id).delay,0)
  assert.equal(rows.find(e=>e.sequence_id===delayed.id).delay,10800)
  const ai = rows.find(e=>e.mode==='ai_until_reply')
  assert.equal(ai.sequence_id,[ai1.id,ai2.id].sort()[0])
  const wall = new Date(ai.next_run_at)
  assert.ok(wall.getUTCDay()>=1 && wall.getUTCDay()<=5)
  assert.ok(wall.getUTCHours()>=9 && wall.getUTCHours()<17)
 } finally { await db.close() }
})

test('AI initial delay is applied before projecting into the sending window', async () => {
 const {db, sequence, call} = await fixture()
 try {
  const s = await sequence({mode:'ai_until_reply',ai_config:{initial_delay_minutes:43200,timezone:'UTC',start:'09:00',end:'17:00',days:[1,2,3,4,5]}})
  await db.query('update sequences set enabled=true where id=$1',[s.id])
  await call()
  const e = (await db.query(`select next_run_at, sequence_batch_next_window(id,enrolled_at + interval '43200 minutes') expected,
   extract(epoch from next_run_at-enrolled_at)/60 delay from sequence_enrollments`)).rows[0]
  assert.ok(Number(e.delay)>=43200, `initial delay was lost: ${e.delay}`)
  assert.equal(new Date(e.next_run_at).toISOString(),new Date(e.expected).toISOString())
 } finally { await db.close() }
})

test('dedupe never enrolls old leads or restarts completed/stopped/paused/replied records', async () => {
 const {db, sequence, call} = await fixture()
 try {
  const old = await call()
  await sequence()
  assert.equal((await call()).created,false)
  assert.equal((await db.query('select * from sequence_enrollments')).rows.length,0)
  await db.query("update leads set raw_data='{}',phone='15555550102' where id=$1",[old.lead_id])
  const r = await call()
  for (const status of ['completed','stopped','paused','active']) {
   await db.query("update sequence_enrollments set status=$1,stop_reason='replied',current_step=1 where lead_id=$2",[status,r.lead_id])
   const before = (await db.query('select * from sequence_enrollments')).rows
   assert.equal((await call()).reason,'idem')
   assert.equal((await db.query(intake.replace("'one')", "'two')"))).rows[0].r.reason,'phone_30d')
   assert.deepEqual((await db.query('select * from sequence_enrollments')).rows,before)
  }
 } finally { await db.close() }
})

test('enrollment failure rolls back lead/card; retry succeeds without an orphan or duplicate', async () => {
 const {db, sequence, call} = await fixture()
 try {
  await sequence()
  await db.exec(`create function fail_fixture() returns trigger language plpgsql as $$ begin raise exception 'synthetic enrollment failure'; end $$;
   create trigger fail_fixture before insert on sequence_enrollments for each row execute function fail_fixture();`)
  await assert.rejects(call(),/synthetic enrollment failure/)
  assert.equal((await db.query('select * from leads')).rows.length,0)
  assert.equal((await db.query('select * from pipeline_leads')).rows.length,0)
  await db.exec('drop trigger fail_fixture on sequence_enrollments')
  assert.equal((await call()).created,true)
  assert.equal((await call()).created,false)
  assert.equal((await db.query('select * from sequence_enrollments')).rows.length,1)
 } finally { await db.close() }
})

test('inactive buyer and new-lead optout fail closed without enrollment; RPC stays service-only', async () => {
 const {db, sequence, call} = await fixture()
 try {
  await sequence()
  await db.exec(`update buyers set is_active=false`)
  await call()
  assert.equal((await db.query('select * from sequence_enrollments')).rows.length,0)
  await db.exec(`update buyers set is_active=true;
   create function optout_fixture() returns trigger language plpgsql as $$ begin new.sms_opted_out=true; return new; end $$;
   create trigger optout_fixture before insert on leads for each row execute function optout_fixture();`)
  await db.query(intake.replaceAll('15555550101','15555550103').replace("'one')","'three')"))
  assert.equal((await db.query('select * from sequence_enrollments')).rows.length,0)
  for (const role of ['anon','authenticated','service_role']) {
   assert.equal((await db.query(`select has_function_privilege($1,'site_lead_intake(uuid,uuid,uuid,text,text,text,jsonb,text)','EXECUTE') ok`,[role])).rows[0].ok,role==='service_role')
  }
 } finally { await db.close() }
})

for (const channel of ['whatsapp','sms']) test(`${channel} reply after creation blocks legacy claim and reply after claim blocks begin before send`, async () => {
 const {db, sequence, call} = await fixture()
 try {
  await sequence()
  const r = await call()
  const e = (await db.query('select * from sequence_enrollments')).rows[0]
  const claimed = (await db.query('select * from claim_legacy_sequence($1)',[e.id])).rows[0]
  assert.ok(claimed.lease_token)
  if (channel==='whatsapp') await db.query("insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,sent_at) values($1,$2,'in','15555550101','15555550200','reply',clock_timestamp())",[buyer,r.lead_id])
  else await db.query("insert into sms_messages(lead_id,direction,body,created_at) values($1,'in','reply',clock_timestamp())",[r.lead_id])
  const result = (await db.query("select begin_sequence_batch($1,$2,'15555550200','synthetic') r",[e.id,claimed.lease_token])).rows[0].r
  assert.equal(result.allowed,false)
  assert.equal((await db.query('select * from claim_legacy_sequence($1)',[e.id])).rows.length,0)
  const stopped = (await db.query('select * from sequence_enrollments')).rows[0]
  assert.equal(stopped.status,'stopped')
  assert.equal(stopped.stop_reason,'replied')
  assert.equal((await db.query("select * from whatsapp_messages where direction='out'")).rows.length,0)
 } finally { await db.close() }
})
