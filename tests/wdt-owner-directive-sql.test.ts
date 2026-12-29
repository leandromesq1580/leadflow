import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { WDT, SALES, NO_ANSWER } from '../src/lib/wdt-voice'

const actor = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const directive = 'Leandro Mesquita, 29/12/2026 00:55 CET: ligar para todos os leads da coluna NÃO ATENDEU; risco TCPA assumido pelo dono.'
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
create table sequence_enrollments(id uuid default gen_random_uuid(),lead_id uuid,buyer_id uuid,sequence_id uuid,current_step int,status text,next_run_at timestamptz,stop_reason text,completed_at timestamptz,delivery_status text default 'idle',enrolled_at timestamptz default now());
create table ai_sequence_suppressions(buyer_id uuid,lead_id uuid,reason text,resolved_at timestamptz);
create table whatsapp_messages(id uuid default gen_random_uuid(),buyer_id uuid,lead_id uuid,direction text,body text,sent_at timestamptz,from_phone text);
create table sms_messages(lead_id uuid,direction text,created_at timestamptz);
create table follow_ups(lead_id uuid,buyer_id uuid,type text,description text,scheduled_at timestamptz,completed_at timestamptz,status text);
insert into buyers(id,auth_user_id) values('${WDT}','${actor}'); insert into pipelines values('${SALES}','${WDT}');
insert into pipeline_stages values('${NO_ANSWER}','${SALES}');`

async function setup(db: PGlite, phones: string[]) {
  await db.exec(fixture)
  for (const file of ['081_site_lead_intake', '085_jarvis_call_queue', '086_wdt_followup', '087_wdt_owner_directive', '088_wdt_directive_over_replies']) {
    await db.exec(readFileSync(`supabase/migrations/${file}.sql`, 'utf8'))
  }
  for (const phone of phones) {
    // Cadastro antigo do site, sem caixa de voz, já na coluna NÃO ATENDEU há mais de 24h.
    await db.query(`with l as (insert into leads(name,phone,platform,assigned_to,created_at) values('Teste',$1,'site',$2,now()-interval '20 days') returning id)
      insert into pipeline_leads(pipeline_id,stage_id,lead_id,position,moved_at) select $3,$4,id,0,now()-interval '2 days' from l`, [phone, WDT, SALES, NO_ANSWER])
  }
  const one = async (expr: string, params: unknown[] = []) => (await db.query<{r:unknown}>(`select ${expr} as r`, params)).rows[0].r
  const direct = () => one(`wdt_owner_directive((select array_agg(id) from leads),$1,now()-interval '5 minutes')`, [directive])
  return { one, direct }
}

test('SQL 087: determinação do dono vira prova própria + retorno; opt-out e resposta do lead continuam mandando; janela Leste/Central', async () => {
  const db = new PGlite()
  const east = '+' + '14075550101', west = '+' + '12135550102', optout = '+' + '15085550103'
  try {
    const { one, direct } = await setup(db, [east, west, optout])
    await db.exec(`update leads set sms_opted_out=true where phone='${optout}'`)
    await assert.rejects(one(`wdt_owner_directive((select array_agg(id) from leads),'curto',now())`), /directive required/)
    assert.equal(await direct(), 2)
    assert.equal(await direct(), 0) // idempotente: prova já existe
    assert.equal(await one('(select count(*)::int from wdt_proofs)'), 3)
    assert.equal(await one(`(select bool_and(proof->>'channel'='owner_directive' and (proof->>'lead_consent')::boolean=false) from wdt_proofs)`), true)
    assert.equal(await one(`(select count(*)::int from wdt_followups where state='pending')`), 2)
    assert.equal(await one(`(select count(*)::int from wdt_followups where phone=$1)`, [optout]), 0)
    assert.equal(await one(`has_function_privilege('service_role','wdt_owner_directive(uuid[],text,timestamptz)','EXECUTE')`), false)
    assert.deepEqual(((await one(`(select array_agg(phone order by phone) from wdt_extra_consents((select array_agg(id) from leads)))`)) as string[]).sort(), [east, west].sort())
    // Janela: só p_east aberto → apenas DDD Leste/Central sai; DDD 213 (Pacífico) espera a janela comum.
    assert.equal(await one(`wdt_claim(array[$1,$2],'literal',false,false)`, [east, west]), null)
    const first = await one(`wdt_claim(array[$1,$2],'literal',false,true)`, [east, west]) as {phone:string;token:string}
    assert.equal(first?.phone, east)
    assert.equal(await one(`wdt_finish('${first.token}','waiting','call-1',null,null,null)`), true)
    assert.equal(await one(`wdt_finish('${first.token}','no_answer',null,'x',null,'call-1')`), true)
    await db.exec(`update wdt_followups set attempted=now()-interval '2 minutes' where phone='${east}'`) // passou o minuto de espera
    assert.equal(await one(`wdt_claim(array[$1,$2],'literal',false,true)`, [east, west]), null)
    const second = await one(`wdt_claim(array[$1,$2],'literal',true,true)`, [east, west]) as {phone:string;token:string}
    assert.equal(second?.phone, west)
    assert.equal(await one(`wdt_finish('${second.token}','waiting','call-2',null,null,null)`), true)
    assert.equal(await one(`wdt_finish('${second.token}','declined',null,'x',null,'call-2')`), true)
    // Fora da lista do minuto nunca liga; lead que respondeu depois da determinação bloqueia (humano assume).
    await db.exec(`update wdt_followups set attempted=now()-interval '2 minutes'; update wdt_followups set state='pending',attempted=null,call_id=null,finished=null where phone='${east}'`)
    await db.query(`insert into whatsapp_messages(buyer_id,lead_id,direction,body,sent_at) select $1,id,'in','Quem é?',now() from leads where phone=$2`, [WDT, east])
    assert.equal(await one(`wdt_claim(array[$1],'literal',true,true)`, [east]), null)
    assert.match(String(await one(`(select description from follow_ups where description like '%Não ligou%' order by completed_at desc limit 1)`)), /resposta/)
  } finally { await db.close() }
})
