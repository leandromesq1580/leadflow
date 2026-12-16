import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { NextRequest, NextResponse } from 'next/server'
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const base={buyer_id:id(1),lead_id:id(3)}
function fixture(){
 const f={user:{id:id(12)} as {id:string}|null,admin:true,claim:true,finish:true,readback:true,sendError:false,missingReceipt:false,claimError:false,reads:0,sends:0,claims:0,finishes:0,rate:true,
   snapshot:{lead:{id:id(3),name:'Contact',phone:'15555550101',language:'pt'},buyer:{id:id(1),name:'Producer'},template:{id:id(6),body:'Hello {nome}',name:'Welcome'},step:{id:id(5)},reply_at:'2026-01-01T00:00:00+00:00'},
 }
 const db={from:(table:string)=>({select:()=>({eq:()=>({single:async()=>({data:{is_admin:f.admin},error:null}),eq:()=>({eq:()=>({maybeSingle:async()=>({data:f.readback?{operation_id:id(7),state:'confirmed',wa_message_id:'fixture-receipt'}:null,error:null})})})})})}),
 rpc:async(name:string,args:Record<string,unknown>)=>{
   if(name==='admin_first_send_snapshot'){f.reads++;return {data:structuredClone(f.snapshot),error:null}}
   if(name==='claim_admin_first_send'){f.claims++;assert.equal(args.p_actor,id(12));return {data:f.claim,error:f.claimError?{}:null}}
   if(name==='finish_admin_first_send'){f.finishes++;return {data:f.finish,error:null}}
   throw Error(name)
 }}
 const dependencies:Record<string,unknown>={
  'next/server':{NextResponse},'node:crypto':{createHash},
  '@/lib/supabase/server':{createServerSupabase:async()=>({auth:{getUser:async()=>({data:{user:f.user},error:null})}})},
  '@/lib/supabase/admin':{createAdminClient:()=>db},
  '@/lib/lead-message-template':{localizeLeadTemplate:async()=>({body:'Hello {nome}'})},
  '@/lib/lead-message-locale':{requireLeadMessageLocale:()=> 'pt'},
  '@/lib/template-render':{renderTemplate:()=> 'Hello Contact'},
  '@/lib/send-guard':{checkSendRate:async()=>({ok:f.rate})},
  '@/lib/wa-bridge':{getBridgeForBuyer:async()=>({ownerBuyerId:id(1)}),postManualBridgeMessage:async()=>{f.sends++;if(f.sendError)throw Error('private network detail');return Response.json(f.missingReceipt?{}:{success:true,id:'fixture-receipt'})}},
  '@/lib/sequence-batch':{canonicalSender:(v:string)=>v.replace(/\D/g,''),verifiedSequenceBridge:async()=>({ownerBuyerId:id(1),phone:'15555550100'})},
 }
 const output:Record<string,(request:NextRequest,context:{params:Promise<{id:string}>})=>Promise<Response>>={}
 const js=ts.transpileModule(readFileSync('src/app/api/admin/sequences/[id]/first-send/route.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
 new Function('require','exports',js)((name:string)=>{assert.ok(name in dependencies,name);return dependencies[name]},output)
 const invoke=(body:unknown)=>output.POST(new NextRequest('http://fixture.invalid/api/admin/sequences/'+id(4)+'/first-send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),{params:Promise.resolve({id:id(4)})}) as Promise<Response>
 const prepare=async()=>{const response=await invoke({...base,action:'preview'});assert.equal(response.status,200);return response.json()}
 const send=async()=>{const p=await prepare();return invoke({...base,action:'send',operation_id:id(7),confirmation:'SEND_FIRST_MESSAGE_ONLY',expected_digest:p.digest,acknowledged_reply_at:p.reply_at})}
 return Object.assign(f,{invoke,prepare,send})
}
test('preview cannot send/claim; confirmation sends once and verifies durable receipt',async()=>{
 const f=fixture();const p=await f.prepare();assert.equal(p.body,'Hello Contact');assert.equal(f.sends,0);assert.equal(f.claims,0)
 const r=await f.send();assert.equal(r.status,200);assert.equal(f.sends,1);assert.equal(f.claims,1);assert.equal(f.finishes,1);assert.equal((await r.json()).enrollments_changed,false)
})
test('own admin session required, never buyer impersonation',async()=>{
 for(const admin of [true,false]){const f=fixture();f.admin=admin;if(admin)f.user=null;const r=await f.invoke({...base,action:'preview'});assert.equal(r.status,admin?401:403);assert.equal(f.reads,0);assert.equal(f.sends,0)}
})
test('strict body, confirmed digest and precise reply acknowledgment fail closed',async()=>{
 const f=fixture();const p=await f.prepare();const body={...base,action:'send',operation_id:id(7),confirmation:'SEND_FIRST_MESSAGE_ONLY',expected_digest:p.digest,acknowledged_reply_at:p.reply_at}
 for(const patch of [{confirmation:'yes'},{expected_digest:'a'.repeat(64)},{acknowledged_reply_at:null},{allow_optout:true},{buyer_id:'malformed'}]){
  const r=await f.invoke({...body,...patch});assert.ok(r.status>=400);assert.equal(f.sends,0);assert.equal(f.claims,0)
 }
})
test('reservation conflict, ambiguous RPC and rate limit never call transport',async()=>{
 for(const variant of ['claim','claimError','rate'] as const){const f=fixture();if(variant==='claimError')f.claimError=true;else f[variant]=false;const r=await f.send();assert.ok(r.status>=400);assert.equal(f.sends,0)}
})
test('timeout/missing receipt/persistence failure/readback failure quarantine, never retry transport',async()=>{
 for(const variant of ['sendError','missingReceipt','finish','readback'] as const){const f=fixture();if(variant==='finish'||variant==='readback')f[variant]=false;else f[variant]=true;const r=await f.send();assert.equal(r.status,503);assert.equal((await r.json()).reconcile_required,true);assert.equal(f.sends,1)}
})
