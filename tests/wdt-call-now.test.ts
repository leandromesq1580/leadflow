import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fixture } from './admin-new-lead-assignment-fixture'
import { handleSiteLeadIntake, SITE_LEAD_DEFAULTS } from '../src/lib/site-lead-intake'
import { WDT, SALES, authorizedVoice } from '../src/lib/wdt-voice'
import { FOLLOWUP_SEQUENCE_ID, enqueueJarvisCall, attemptJarvisCall, supabaseJarvisStore, type JarvisDeps } from '../src/lib/jarvis-call'

const action = 'Quero uma ligação agora'
const owner = '+' + '1407' + '5550101', phone = '+' + '1202' + '5550123'
const env = { VERCEL_ENV:'production', WDT_CONSENT_FROM:'2025-01-01T00:00:00.000Z', WDT_BRIDGE_KEY:randomBytes(32).toString('hex'),
  JARVIS_CALL_ENABLED:'1', JARVIS_TOKEN:'fixture', WDT_VOICE_V1_TEXT:'literal', WDT_FOLLOWUP_ENABLED:'1', WDT_FOLLOWUP_PHONES:owner,
  JARVIS_CALL_ALLOWED_PHONES:owner, SITE_LEAD_INTAKE_SECRET:randomBytes(24).toString('hex') }
const leadId = randomUUID(), buyerId = WDT
const consent = (at:string) => ({version:'wdt-voice-v1', scope:'vendedor_initial_and_followup', at, phone, text:'literal', granted:true, action})

test('somente escolha exata de voz agora, sem aceitar novos campos arbitrários', () => {
  const at = new Date().toISOString(), proof = consent(at)
  const valid = (v:unknown) => authorizedVoice(v,phone,'/vendedor',at,Date.parse(at),'literal')
  assert.equal(valid(proof),true)
  for(const other of [{action:'yes'},{granted:false},{extra:1},{action:null},{action:undefined},{version:'fake'}]) assert.equal(valid({...proof,...other}),false)
})

test('24 horas, inclusive madrugada e horário de verão; sem reabrir filas antigas ou burlar opt-out',async()=>{
  for (const month of ['01','07']) for(let h=0;h<24;h++) {
    const now = new Date(`2026-${month}-15T${String(h).padStart(2,'0')}:15:00Z`)
    let sent=0, claimed=false, show=true, due=''
    const lead={name:'Teste',phone,assignedTo:WDT,consentedAt:now.toISOString(),callNow:true}
    const deps:JarvisDeps={env,now:()=>now,fetch:async(_,init)=>{
      sent++;assert.ok(new Headers(init.headers).has('x-wdt-call'));assert.equal(JSON.parse(String(init.body)).parameters.lead_origin,'registration')
      return Response.json({success:true,result:{called:true,call_id:randomUUID()}})
    },store:{getLead:async()=>show?lead:null, enqueue:async a=>{due=a.dueAt.toISOString();return true},
      claim:async()=>{if(claimed)return {claimed:false};claimed=true;return {claimed:true}},finish:async()=>true,defer:async()=>true,listDue:async()=>[leadId]}}
    assert.equal((await enqueueJarvisCall({leadId,buyerId},deps)).reason,'queued',now.toISOString())
    assert.equal(due,now.toISOString())
    assert.equal(await attemptJarvisCall(leadId,deps),'called')
    await attemptJarvisCall(leadId,deps);assert.equal(sent,1)
    if (h!==6) continue
    claimed=false;lead.consentedAt=new Date(+now-301000).toISOString()
    assert.equal(await attemptJarvisCall(leadId,deps),'deferred')
    lead.consentedAt=now.toISOString();lead.callNow=false
    assert.equal(await attemptJarvisCall(leadId,deps),'deferred')
    lead.callNow=true;deps.store.claim=async()=>{show=false;return {claimed:true}}
    assert.equal(await attemptJarvisCall(leadId,deps),'failed');assert.equal(sent,1)
  }
})

test('Postgres: cadastro real, fila, resposta automática do /obrigado, Qualificado e apenas uma saída simulada', async()=>{
  const {db,q}=await fixture()
  try {
    await db.exec('alter table leads add column if not exists platform text; create table if not exists appointments(lead_id uuid);')
    for(const file of ['013_followup_status','081_site_lead_intake','084_site_lead_sequence_enrollment','085_jarvis_call_queue','086_wdt_followup','087_wdt_owner_directive','089_wdt_call_now']) {
      await db.exec(readFileSync(`supabase/migrations/${file}.sql`,'utf8'))
    }
    const qualified='093ce3b2-7ffd-47c2-86e0-5efaee20d508', old=SITE_LEAD_DEFAULTS.stageId
    await q(`insert into buyers(id,auth_user_id,name,email,is_admin) values($1,$2,'Teste','demo@example.invalid',true)`,[WDT,randomUUID()])
    await q(`insert into pipelines(id,buyer_id,name,is_default) values($1,$2,'Vendas',true)`,[SALES,WDT])
    for(const [i,id] of [old,qualified].entries())await q(`insert into pipeline_stages(id,pipeline_id,name,position) values($1,$2,$3,$4)`,[id,SALES,'Etapa '+i,i])
    await q(`insert into sequences(id,buyer_id,name,trigger_stage_id,reply_stage_id,enabled,mode) values($1,$2,'Teste',$3,$4,true,'legacy')`,[FOLLOWUP_SEQUENCE_ID,WDT,old,qualified])
    await q(`insert into sequence_steps(sequence_id,step_order,delay_hours,custom_body) values($1,1,0,'Teste')`,[FOLLOWUP_SEQUENCE_ID])
    const rpc=async(fn:string,args:Record<string,unknown>)=>{
      assert.match(fn,/^(?:wdt_[a-z_]+|[a-z]+_jarvis_call)$/)
      const keys=Object.keys(args);for(const key of keys)assert.match(key,/^p_[a-z_]+$/)
      const data=fn==='wdt_extra_consents'?[]:(await q(`select ${fn}(${keys.map((k,i)=>k+'=> $'+(i+1)).join(',')}) as r`,Object.values(args)))[0].r
      return {data,error:null}
    }
    const at=new Date().toISOString(),proof=consent(at)
    const submit=()=>handleSiteLeadIntake(new Request('https://crm.invalid',{method:'POST',headers:{'x-intake-secret':env.SITE_LEAD_INTAKE_SECRET},body:JSON.stringify({nome:'Teste',whatsapp:phone,pagina:'/vendedor',recebido:at,idem:'now-test',voice_consent:proof})}),{rpc},env)
    const lead=(await (await submit()).json()).lead_id
    assert.ok(lead);assert.ok((await (await submit()).json()).deduped)
    const row=async()=>(await q('select * from leads where id=$1',[lead]))[0]
    const query={select:()=>query,eq:()=>query,in:()=>query,lt:()=>query,limit:async()=>({data:[]}),gte:async()=>({data:[await row()]}),maybeSingle:async()=>({data:await row()})}
    const store=supabaseJarvisStore({rpc,from:()=>query} as unknown as Parameters<typeof supabaseJarvisStore>[0],env)
    let sends=0
    const deps:JarvisDeps={store,env,now:()=>new Date(),fetch:async()=>{sends++;return Response.json({success:true,result:{called:true,call_id:randomUUID()}})}}
    assert.equal((await q(`select has_function_privilege('authenticated','wdt_call_now_allowed(uuid,text,jsonb)','EXECUTE') as ok`))[0].ok,false)
    assert.equal((await rpc('wdt_call_now_allowed',{p_lead:lead,p_phone:phone,p_proof:{...proof,at:'invalid'}})).data,false)
    assert.equal((await enqueueJarvisCall({leadId:lead,buyerId},deps)).reason,'queued')
    const msg='Olá! Sou Teste. Acabei de pedir uma demonstração do Vendedor 24/7 e quero combinar o horário.'
    await q(`insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body) values($1,$2,'in',$3,$4,$5)`,[WDT,lead,phone,owner,msg])
    await q(`select materialize_sequence_reply_move($1,$2)`,[WDT,lead]);await q('select drain_sequence_reply_moves()')
    assert.equal((await q('select stage_id from pipeline_leads where lead_id=$1',[lead]))[0].stage_id,qualified)
    assert.equal((await q('select status from sequence_enrollments where lead_id=$1',[lead]))[0].status,'stopped')
    assert.equal((await rpc('wdt_initial_allowed',{p_lead:lead,p_phone:phone})).data,false)
    assert.equal((await store.getLead(lead))?.callNow,true)
    for(const deny of ["update whatsapp_messages set body='Agora não' where lead_id=$1",'update leads set sms_opted_out=true where id=$1','update pipeline_leads set sequence_reply_moved_at=null where lead_id=$1','insert into appointments(lead_id) values($1)',`update leads set raw_data=raw_data #- '{voice_consent,action}' where id=$1`,"update whatsapp_messages set direction='out' where lead_id=$1"]) {
      await db.exec('begin');await q(deny,[lead]);assert.equal(await store.getLead(lead),null,deny);await db.exec('rollback')
    }
    const results=await Promise.all([attemptJarvisCall(lead,deps),attemptJarvisCall(lead,deps)])
    assert.ok(results.includes('called'));assert.equal(sends,1)
    assert.equal((await q('select status from jarvis_call_queue where lead_id=$1',[lead]))[0].status,'called')
  } finally {await db.close()}
})
