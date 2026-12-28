import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes,randomUUID } from 'node:crypto'
import {consentRows,commercialPhone} from '../src/lib/wdt-rollout'
import {nextCommercialWindow} from '../src/lib/jarvis-call'
import { resolve } from 'node:path'
import { attemptJarvisCall, enqueueJarvisCall, WDT_BUYER_ID, type JarvisDeps } from '../src/lib/jarvis-call'
import { runFollowup } from '../src/lib/wdt-followup'
const phone='+'+'1202'+'5550123',owner='+'+'1407'+'5550101',id=randomUUID()
const now=new Date('2026-12-28T20:30:00Z'), start='2026-12-28T20:00:00.000Z'
const env={VERCEL_ENV:'production',WDT_CONSENT_FROM:start,WDT_BRIDGE_KEY:randomBytes(32).toString('hex'),JARVIS_TOKEN:'fixture',JARVIS_CALL_ENABLED:'1',WDT_FOLLOWUP_ENABLED:'1',WDT_VOICE_V1_TEXT:'literal',JARVIS_CALL_ALLOWED_PHONES:owner,WDT_FOLLOWUP_PHONES:owner}
const lead={assignedTo:WDT_BUYER_ID,phone,name:'Teste',consentedAt:'2026-12-28T20:12:00.000Z'}
const params={buyerId:WDT_BUYER_ID,leadId:id}
function harness(row:typeof lead,conf=env){
 const sent:RequestInit[]=[]
 const deps:JarvisDeps={env:conf,now:()=>now,fetch:async(_,init)=>{sent.push(init);return Response.json({success:true,result:{called:true,call_id:id}})},store:{getLead:async()=>row,enqueue:async()=>true,claim:async()=>({claimed:true}),finish:async()=>true,defer:async()=>true,listDue:async()=>[id]}}
 return {sent,deps}
}
test('US overlap, valid form evidence and prior phone exclusion',async()=>{
 assert.equal(nextCommercialWindow(new Date('2026-06-25T14:12:00Z')).toISOString(),'2026-06-25T19:00:00.000Z')
 const at=lead.consentedAt
 const v={version:'wdt-voice-v1',granted:true,at,phone,scope:'vendedor_initial_and_followup',text:env.WDT_VOICE_V1_TEXT}
 const raw={pagina:'https://wdtagencia.digital/vendedor',recebido:at,voice_consent:v}
 const row={phone_digits:phone.slice(1),assigned_to:WDT_BUYER_ID,raw_data:raw,created_at:at}
 let history:unknown[]=[]
 const query={select:()=>query,eq:()=>query,in:()=>query,lt:()=>query,gte:()=>({data:[row]}),limit:()=>({data:history})}
 const read=()=>consentRows({from:()=>query} as unknown as Parameters<typeof consentRows>[0],[id],env)
 assert.equal(commercialPhone((await read())[0],env,now),phone)
 v.phone=owner;assert.deepEqual(await read(),[]);v.phone=phone
 v.granted=false;assert.deepEqual(await read(),[]);v.granted=true
 history=[{phone_digits:phone.slice(1)}];assert.deepEqual(await read(),[])
})
test('new opt-in beyond owner pilot → initial + manual followup, signed for exact request only',async()=>{
 const {sent,deps}=harness(lead)
 assert.equal((await enqueueJarvisCall(params,deps)).enqueued,true)
 assert.equal(await attemptJarvisCall(id,deps),'called')
 const db={rpc:async(fn:string,args:Record<string,unknown>)=>({data:fn==='wdt_claim'?(args.p_phones as string[]).includes(phone)?{phone,token:randomUUID(),name:'Teste'}:null:fn==='wdt_finish'}),pendingConsent:async()=>[lead]}
 assert.equal(await runFollowup(db,env,deps.fetch as typeof fetch,now),'waiting')
 assert.equal(sent.length,2)
 const bridge=process.env.OFFLINE_JARVIS?await import(resolve(process.env.OFFLINE_JARVIS,'core/wdt-bridge.js')):null
 for(const [i,init] of sent.entries()){
  const body=JSON.parse(String(init.body)),headers=new Headers(init.headers), ticket=headers.get('x-wdt-call')
  assert.ok(ticket);assert.equal(body.parameters.to,phone);assert.equal(body.parameters.scheduling,true)
  assert.equal(body.parameters.lead_origin,i?'followup_no_answer':'registration')
  if(bridge){
   const check=(b:unknown)=>bridge.verifyTicket(ticket,b,{CLIENT_ID:'leandro',WDT_BRIDGE_KEY:env.WDT_BRIDGE_KEY})
   assert.equal(check({...body,parameters:{...body.parameters,to:owner}}),false)
   assert.equal(check(body),true);assert.equal(check(body),false)
  }
 }
})
test('old, no proof, changed number, non-US, absent flag, wrong environment and invalid settings: no POST',async()=>{
 for (const row of [{...lead,consentedAt:''},{...lead,consentedAt:'2026-12-28T19:59:00Z'},{...lead,phone:'+'+'1416'+'5550123'},{...lead,assignedTo:randomUUID()}]) {
  const {sent,deps}=harness(row);assert.equal((await enqueueJarvisCall(params,deps)).enqueued,false);await attemptJarvisCall(id,deps);assert.equal(sent.length,0)
 }
 for(const patch of [{WDT_CONSENT_FROM:''},{WDT_CONSENT_FROM:'all'},{JARVIS_CALL_ALLOWED_PHONES:''},{WDT_BRIDGE_KEY:''},{WDT_FOLLOWUP_ENABLED:'0'},{VERCEL_ENV:'preview'},{JARVIS_BASE_URL:'https://example.invalid'}]){
  const {sent,deps}=harness(lead,{...env,...patch});await attemptJarvisCall(id,deps);assert.equal(sent.length,0)
 }
})
