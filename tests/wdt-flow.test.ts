import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { followupConfig, followupOutcome, runFollowup } from '../src/lib/wdt-followup'
const id='11111111-1111-4111-8111-111111111111'
const phone='+'+'12025550123'
const env={WDT_FOLLOWUP_ENABLED:'1',WDT_FOLLOWUP_PHONES:phone,JARVIS_CALL_ENABLED:'1',JARVIS_TOKEN:'test-only',WDT_VOICE_V1_TEXT:'literal'}
const job={phone,token:'fixture',name:'Contato',call_id:id}
const base={id,to:phone,status:'completed',ended_at:new Date().toISOString(),followup:{version:1,disposition:'booked',has_company:true,challenge:'Falar inglês'}}
const start=new Date(Date.now()+86400000).toISOString()
const eventId=createHash('sha256').update('leandro\0'+id).digest('hex')
const record={...base,scheduling:{managed:true,booking:{status:'confirmed',start,eventId}}}
test('piloto explícito; nunca all, preview, origem errada nem flag global desativada',()=>{
 assert.deepEqual(followupConfig(env).phones,[phone])
 for(const e of [{WDT_FOLLOWUP_PHONES:'all'},{WDT_FOLLOWUP_PHONES:''},{VERCEL_ENV:'preview'},{JARVIS_CALL_ENABLED:'0'},{JARVIS_BASE_URL:'https://example.invalid'},{JARVIS_CALL_ALLOWED_PHONES:'000'},{WDT_FOLLOWUP_ENABLED:'0'}]) assert.deepEqual(followupConfig({...env,...e}).phones,[])
})
test('reserva exige recibo da mesma ligação e telefone; recusa tem prioridade',()=>{
 const booked=followupOutcome(job,record)
 assert.equal(booked?.state,'booked'); assert.match(booked!.note,/Falar inglês/)
 assert.equal(followupOutcome(job,{...record,id:'wrong'}),null)
 assert.equal(followupOutcome(job,{...record,to:'wrong'}),null)
 for(const scheduling of [undefined,{...record.scheduling,review_required:true},{managed:true,booking:{...record.scheduling.booking,eventId:'errado'}}]) assert.equal(followupOutcome(job,{...record,scheduling})?.state,'unknown')
 for(const disposition of ['declined','do_not_contact']) assert.equal(followupOutcome(job,{...record,followup:{version:1,disposition}})?.state,disposition)
})
test('uma discagem e só GET até o resultado final; 404 ou parcial não rediscam',async()=>{
 const methods:string[]=[]; const results:string[]=[];let req:Record<string,unknown>={}
 const db={rpc:async (fn:string,args:Record<string,unknown>)=>{
   if(fn==='wdt_next')return {data:results.length?job:null}
   if(fn==='wdt_claim')return {data:job}
   results.push(String(args.p_state));return {data:true}
 }}
 const transport=async(_:string,init:RequestInit)=>{methods.push(init.method!);if(init.method==='POST'){req=JSON.parse(String(init.body)).parameters;return Response.json({success:true,result:{called:true,call_id:id}})}
  if(methods.length===2)return new Response(null,{status:404});return Response.json(methods.length===3?{id}:record)}
 for(let k=0;k<4;k++) await runFollowup(db,env,transport,new Date('2026-12-28T20:15:00Z'))
 assert.deepEqual(methods,['POST','GET','GET','GET']);assert.equal(req.lead_origin,'followup_no_answer');assert.equal(req.scheduling,true);assert.deepEqual(results,['waiting','booked'])
})
