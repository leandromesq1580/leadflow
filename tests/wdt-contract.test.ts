import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fixture} from './admin-new-lead-assignment-fixture'
import {handleSiteLeadIntake,SITE_LEAD_DEFAULTS} from '../src/lib/site-lead-intake'
import {WDT,SALES,NO_ANSWER} from '../src/lib/wdt-voice'
import {runFollowup} from '../src/lib/wdt-followup'

test('site → intake 084 + 086 → move manual → voz → resultado no card; sem rede',async()=>{
 const {db,q}=await fixture()
 try {
 const actor=randomUUID(),old=SITE_LEAD_DEFAULTS.stageId
 const booked='11183abb-a072-4760-9033-a0c8b12c1725', lost='e6597474-a18e-4d8e-a779-a794086ab2c6'
 await db.exec('alter table leads add column if not exists platform text;')
 for(const f of ['013_followup_status','081_site_lead_intake','084_site_lead_sequence_enrollment','085_jarvis_call_queue','086_wdt_followup','087_wdt_owner_directive'])await db.exec(readFileSync(`supabase/migrations/${f}.sql`,'utf8'))
 await q(`insert into buyers(id,auth_user_id,name,email,is_admin) values($1,$2,'Teste','test@example.invalid',true)`,[WDT,actor])
 await q(`insert into pipelines(id,buyer_id,name,is_default) values($1,$2,'Vendas',true)`,[SALES,WDT])
 for(const [i,id] of [old,NO_ANSWER,booked,lost].entries())await q(`insert into pipeline_stages(id,pipeline_id,name,position) values($1,$2,$3,$4)`,[id,SALES,'Stage '+i,i])
 const rpc=async(fn:string,args:Record<string,unknown>)=>{
  assert.match(fn,/^wdt_[a-z_]+$/)
  const keys=Object.keys(args);for(const key of keys)assert.match(key,/^p_[a-z_]+$/)
  const data=(await q(`select ${fn}(${keys.map((k,i)=>k+'=> $'+(i+1)).join(',')}) as r`,Object.values(args)))[0].r
  return {data,error:null}
 }
 const site=process.env.OFFLINE_WDT_SITE?await import(resolve(process.env.OFFLINE_WDT_SITE,'offline.cjs')):null
 const voice=process.env.OFFLINE_JARVIS?await import(resolve(process.env.OFFLINE_JARVIS,'core/followup.js')):null
 const literal=site?.text||'literal', secret='x'.repeat(40)
 for(const [i,scenario] of ['booked','declined','busy','no_answer','no_opt_in','moved','timeout','unknown','do_not_contact','old_booking','phone_changed','early'].entries()){
  const phone='+'+'120255501'+String(i).padStart(2,'0'), at=new Date().toISOString(), page='https://wdtagencia.digital/vendedor'
  const env={SITE_LEAD_INTAKE_SECRET:secret,WDT_VOICE_V1_TEXT:literal,JARVIS_TOKEN:'fixture-only',JARVIS_CALL_ENABLED:'1',WDT_FOLLOWUP_ENABLED:'1',WDT_FOLLOWUP_PHONES:phone}
  const granted=scenario!=='no_opt_in'
  const body=site?(await site.intercept('candidata',JSON.stringify({nome:'Teste',whatsapp:phone,pagina:page,consent:'sim',voice_opt_in:granted,voice_text:literal,voice_version:site.version}))).posts[0].body:
   {nome:'Teste',whatsapp:phone,pagina:page,recebido:at,idem:'test-'+i,voice_consent:{version:'wdt-voice-v1',at,phone,granted,text:literal,scope:'vendedor_initial_and_followup'}}
  const r=await handleSiteLeadIntake(new Request('https://crm.invalid',{method:'POST',headers:{'x-intake-secret':secret},body:JSON.stringify(body)}),{rpc},env)
  assert.equal(r.status,200,scenario)
  const lead=(await r.json()).lead_id
  const card=(await q(`select id from pipeline_leads where lead_id=$1`,[lead]))[0].id
  assert.equal((await rpc('wdt_initial_allowed',{p_lead:lead,p_phone:phone})).data,granted)
  await rpc('wdt_manual_move',{p_card:card,p_old:old,p_position:0,p_actor:actor,p_phones:[phone]})
  if(scenario==='moved')await q('update pipeline_leads set stage_id=$1 where id=$2',[old,card])
  if(scenario==='phone_changed')await q(`update leads set phone='invalid' where id=$1`,[lead])
  if(scenario==='old_booking')await q(`insert into follow_ups(lead_id,buyer_id,type,description,scheduled_at) values($1,$2,'meeting','Demo',now()+interval '1 day')`,[lead,WDT])
  await db.exec(`update wdt_followups set attempted=now()-interval '5 minutes' where finished is not null`)
  const id=randomUUID();let posts=0
  const send=async(url:string,init:RequestInit)=>{
   if(init.method==='POST'){
    posts++;assert.equal(JSON.parse(String(init.body)).parameters.to,phone)
    if(scenario==='timeout')throw new Error('timeout')
    return Response.json({success:true,result:{called:true,call_id:id}})
   }
   assert.ok(url.endsWith(id))
   const row=(role:string,text:string)=>({role,text})
   const transcript=scenario==='no_answer'?[]:[row('agent','Você ainda tem interesse?'),row('user',({declined:'Não.',busy:'Estou ocupado',unknown:'Não entendi.',do_not_contact:'Não me ligue mais'} as Record<string,string>)[scenario]||'Sim')]
   if(scenario==='booked')transcript.push(row('agent','Você tem empresa nos EUA?'),row('user','Sim'),row('agent','Qual é seu maior desafio?'),row('user','Vender em inglês'))
   const f=voice?voice.followupResult({transcript,status:scenario==='no_answer'?'no-answer':'completed'}):{version:1,disposition:scenario,has_company:true,challenge:'Vender em inglês'}
   const booking=scenario==='booked'?{status:'confirmed',eventId:createHash('sha256').update('leandro\0'+id).digest('hex'),start:new Date(Date.now()+86400000).toISOString()}:null
   if(booking && f.disposition==='interested')f.disposition='booked'
   assert.equal(f.disposition,scenario,scenario)
   return Response.json({to:phone,id,ended_at:at,status:'completed',scheduling:{managed:true,booking},followup:f})
  }
  const now=new Date(scenario==='early'?'2026-12-28T08:00Z':'2026-12-28T20:30Z')
  for(let n=0;n<3;n++)await runFollowup({rpc},env,send,now)
  const refused=['do_not_contact','declined'].includes(scenario)
  const dest=(await q('select stage_id from pipeline_leads where id=$1',[card]))[0].stage_id
  const blocked=['no_opt_in','moved','old_booking','phone_changed','early'].includes(scenario)
  assert.equal(posts,blocked?0:1,scenario)
  assert.equal(dest,scenario==='booked'?booked:refused?lost:scenario==='moved'?old:NO_ANSWER,scenario)
  const notes=await q(`select description from follow_ups where lead_id=$1 and type='note' and status='completed'`,[lead])
  if(scenario==='booked')assert.match(notes.map(x=>x.description).join(' '),/Empresa nos EUA: sim.*Vender em inglês/)
  if(refused) assert.equal((await rpc('wdt_contact_allowed',{p_phone:phone,p_voice:false})).data,false)
  if(scenario==='early')await q(`update pipeline_leads set stage_id=$1 where id=$2`,[old,card])
  console.log(scenario,{posts,notes:notes.length,destination:dest===booked?'Reagendado':dest===lost?'Perdido':dest===old?'Novo lead':'NÃO ATENDEU'})
 }
 }finally{await db.close()}
})
