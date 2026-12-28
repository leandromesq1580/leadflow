import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { WDT, SALES, NO_ANSWER } from '../src/lib/wdt-voice'
import { SITE_LEAD_DEFAULTS } from '../src/lib/site-lead-intake'

const phone = '+' + '12025550123'
const actor = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const old = SITE_LEAD_DEFAULTS.stageId
const lost = 'e6597474-a18e-4d8e-a779-a794086ab2c6'
const booked = '11183abb-a072-4760-9033-a0c8b12c1725'
const fixture = `
create role anon; create role authenticated; create role service_role;
create table buyers(id uuid primary key, auth_user_id uuid, is_active boolean default true);
create table team_members(auth_user_id uuid,is_active boolean);
create table leads(id uuid primary key default gen_random_uuid(),name text,phone text,phone_digits text generated always as (substr(phone,2)) stored,
 email text,state text,city text,interest text,campaign_name text,form_name text,platform text,raw_data jsonb,type text,status text,product_type text,
 lead_language text,assigned_to uuid,assigned_to_member uuid,archived boolean default false,sms_opted_out boolean default false,contract_closed boolean default false,created_at timestamptz default now());
create table pipelines(id uuid primary key,buyer_id uuid);
create table pipeline_stages(id uuid primary key,pipeline_id uuid);
create table pipeline_leads(id uuid primary key default gen_random_uuid(),pipeline_id uuid,stage_id uuid,lead_id uuid,position integer,moved_at timestamptz);
create table sequence_enrollments(id uuid,lead_id uuid,buyer_id uuid,sequence_id uuid,current_step int,status text,next_run_at timestamptz,stop_reason text,completed_at timestamptz,delivery_status text default 'idle');
create table ai_sequence_suppressions(buyer_id uuid,lead_id uuid,reason text,resolved_at timestamptz);
create table whatsapp_messages(buyer_id uuid,lead_id uuid,direction text,sent_at timestamptz,from_phone text);
create table sms_messages(lead_id uuid,direction text,created_at timestamptz);
create table follow_ups(lead_id uuid,buyer_id uuid,type text,description text,scheduled_at timestamptz,completed_at timestamptz,status text);
insert into buyers(id,auth_user_id) values('${WDT}','${actor}'); insert into pipelines values('${SALES}','${WDT}');
insert into pipeline_stages select unnest(array['${old}','${NO_ANSWER}','${lost}','${booked}']::uuid[]),'${SALES}';`

async function setup(db: PGlite) {
  await db.exec(fixture)
  for (const file of ['081_site_lead_intake', '085_jarvis_call_queue', '086_wdt_followup']) {
    await db.exec(readFileSync(`supabase/migrations/${file}.sql`, 'utf8'))
  }
  const now = new Date().toISOString()
  const raw = { source: 'site_intake', recebido: now, pagina: '/vendedor', voice_consent: { version: 'wdt-voice-v1', scope: 'vendedor_initial_and_followup', granted: true, text: 'literal', phone, at: now } }
  await db.query(`select wdt_site_intake($1,$2,$3,'Teste',$4,'wdtagencia.digital/vendedor',$5,'abc',true)`, [WDT, SALES, old, phone, raw])
  const one = async (expr: string) => (await db.query<{r:unknown}>(`select ${expr} as r`)).rows[0].r
  const move = () => one(`wdt_manual_move((select id from pipeline_leads),'${old}',0,'${actor}',array['${phone}'])`)
  return { one, move }
}

test('SQL: sem backfill, prova não editável pelo CRM, corrida, supressão e recusa atômica', async () => {
  const db = new PGlite()
  try {
    const { one, move } = await setup(db)
    assert.equal(await one('(select count(*)::int from wdt_followups)'), 0)
    assert.equal(await one(`has_function_privilege('authenticated','wdt_manual_move(uuid,uuid,integer,uuid,text[])','EXECUTE')`), false)
    await db.exec(`insert into sequence_enrollments(buyer_id,lead_id,sequence_id,status) select assigned_to,id,'1436626d-dc57-4782-990e-c5496317802a','active' from leads`)
    await move()
    assert.equal(await one('(select status from sequence_enrollments)'), 'stopped')
    assert.equal(await one('(select state from wdt_followups)'), 'pending')
    const claim = () => one(`wdt_claim(array['${phone}'],'literal',true)`)
    const jobs = (await Promise.all([claim(), claim()])).filter(Boolean) as {token:string}[]
    assert.equal(jobs.length, 1)
    const token = jobs[0].token
    assert.equal(await one(`wdt_finish('${token}','waiting','call-1',null,null,null)`), true)
    assert.equal(await one(`wdt_finish('${token}','declined',null,null,null,'call-1')`), true)
    assert.equal(await one(`wdt_finish('${token}','declined',null,null,null,'call-1')`), false)
    assert.equal(await one('(select stage_id from pipeline_leads)'), lost)
    assert.equal(await one(`wdt_contact_allowed('${phone}',false)`), false)
    assert.equal(await one(`wdt_contact_allowed('${phone}',true)`), false)
  } finally { await db.close() }
})
