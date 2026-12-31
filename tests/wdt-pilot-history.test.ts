import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fixture } from './admin-new-lead-assignment-fixture'
import { handleSiteLeadIntake, SITE_LEAD_DEFAULTS } from '../src/lib/site-lead-intake'
import { WDT, SALES } from '../src/lib/wdt-voice'
import { FOLLOWUP_SEQUENCE_ID, enqueueJarvisCall, attemptJarvisCall, nyParts, nyWallToInstant, supabaseJarvisStore, type JarvisDeps } from '../src/lib/jarvis-call'

// Regressão: o telefone do piloto pode ter um cadastro arquivado anterior ao início do opt-in.
// Causa isolada: consentRows() descarta o telefone por ter cadastro WDT ANTERIOR ao corte (WDT_CONSENT_FROM);
// getLead() devolve null para call-now sem essa prova → enqueue 'lead_not_found' (silencioso), e o 1º WhatsApp não é segurado.
// Este teste usa Postgres real (PGlite) + migrations reais + consulta que APLICA os filtros eq/in/lt/gte/limit,
// e NÃO depende de nenhuma mensagem de saída posterior.
const action = 'Quero uma ligação agora'
const owner = '+' + '1407' + '5550101', stranger = '+' + '1202' + '5550123'
const CUT = '2025-01-01T00:00:00.000Z'
const env = { VERCEL_ENV:'production', WDT_CONSENT_FROM:CUT, WDT_BRIDGE_KEY:randomBytes(32).toString('hex'),
  JARVIS_CALL_ENABLED:'1', JARVIS_TOKEN:'fixture', WDT_VOICE_V1_TEXT:'literal', WDT_FOLLOWUP_ENABLED:'1', WDT_FOLLOWUP_PHONES:owner,
  JARVIS_CALL_ALLOWED_PHONES:owner, SITE_LEAD_INTAKE_SECRET:randomBytes(24).toString('hex') }
const consent = (phone:string, at:string) => ({version:'wdt-voice-v1', scope:'vendedor_initial_and_followup', at, phone, text:'literal', granted:true, action})

type Row = Record<string, unknown>
// Construtor de consulta mínimo, porém FIEL: cada filtro vira SQL parametrizado.
function pgQuery(q:(sql:string,args?:unknown[])=>Promise<Row[]>, table:string) {
  const where:string[]=[], args:unknown[]=[]; let cols='*', lim='', single=false
  const add=(sql:string,v:unknown)=>{args.push(v);where.push(sql.replace('$',`$${args.length}`))}
  const run=async()=>{
    const rows=await q(`select ${cols} from ${table}${where.length?' where '+where.join(' and '):''}${lim}`,args)
    return {data:single?(rows[0]??null):rows,error:null}
  }
  const b:Record<string,unknown>={
    select:(c:string)=>{cols=c;return b}, eq:(c:string,v:unknown)=>{add(`${c} = $`,v);return b},
    in:(c:string,v:unknown[])=>{add(`${c} = any($::${c==='id'?'uuid':'text'}[])`,v);return b},
    lt:(c:string,v:unknown)=>{add(`${c} < $::timestamptz`,v);return b}, gte:(c:string,v:unknown)=>{add(`${c} >= $::timestamptz`,v);return b},
    limit:(n:number)=>{lim=` limit ${Number(n)}`;return b}, maybeSingle:()=>{single=true;return run()},
    then:(ok:(v:unknown)=>unknown,bad:(e:unknown)=>unknown)=>run().then(ok,bad),
  }
  return b
}

test('piloto do titular com cadastro anterior ao corte: pedido "ligação agora" entra na fila e liga uma vez', async () => {
  const r=await scenarioWithCall({phone:owner,history:true})
  assert.equal(r.enq.reason,'queued')
  assert.deepEqual(r.queued,['pending'])
  assert.equal(r.attempt1,'called'); assert.notEqual(r.attempt2,'called')
  assert.equal(r.sends,1); assert.equal(r.finalStatus,'called')
})

test('controle: piloto sem histórico anterior também entra (comportamento já correto)', async () => {
  const r=await scenarioWithCall({phone:owner,history:false})
  assert.equal(r.enq.reason,'queued'); assert.equal(r.attempt1,'called'); assert.equal(r.sends,1)
})

test('NÃO relaxa o bloqueio legítimo: telefone fora do piloto com cadastro anterior ao corte continua sem fila e sem ligação', async () => {
  const r=await scenarioWithCall({phone:stranger,history:true})
  assert.equal(r.enq.reason,'lead_not_found'); assert.deepEqual(r.queued,[])
  assert.notEqual(r.attempt1,'called'); assert.equal(r.sends,0)
})

test('piloto com histórico mantém as demais travas: sem prova válida, mensagem de saída anterior, opt-out ou agenda → nenhuma ligação', async () => {
  for (const deny of [
    `update leads set raw_data=jsonb_set(raw_data,'{voice_consent,granted}','false') where id=$1`,
    `update leads set sms_opted_out=true where id=$1`,
    `insert into appointments(lead_id) values($1)`,
    `insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body) values('${WDT}',$1,'out','x','y','oi')`,
  ]) {
    const r=await scenarioWithCall({phone:owner,history:true,beforeAttempt:deny})
    assert.equal(r.enq.reason,'queued',deny); assert.notEqual(r.attempt1,'called',deny); assert.equal(r.sends,0,deny)
  }
})

const scenarioWithCall=(o:{phone:string,history:boolean,beforeAttempt?:string})=>scenarioInner(o)

async function scenarioInner(opts:{phone:string,history:boolean,beforeAttempt?:string}) {
  const {db,q}=await fixture()
  try {
    const built=await buildInto(db,q,opts)
    if (opts.beforeAttempt) await q(opts.beforeAttempt,[built.lead])
    const attempt1=await attemptJarvisCall(built.lead,built.deps)
    const attempt2=await attemptJarvisCall(built.lead,built.deps)
    const rows=await q('select status from jarvis_call_queue where lead_id=$1',[built.lead])
    return {enq:built.enq,queued:built.queued,attempt1,attempt2,sends:built.sends(),finalStatus:rows[0]?.status}
  } finally { await db.close() }
}

async function buildInto(db:{exec:(s:string)=>Promise<unknown>},q:(sql:string,args?:unknown[])=>Promise<Row[]>,opts:{phone:string,history:boolean}) {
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
  if (opts.history)
    await q(`insert into leads(name,phone,assigned_to,platform,created_at,archived) values('Antigo',$1,$2,'site',$3,true)`,[opts.phone,WDT,'2024-12-31T00:00:00Z'])
  const rpc=async(fn:string,args:Record<string,unknown>)=>{
    const keys=Object.keys(args)
    const data=fn==='wdt_extra_consents'?[]:(await q(`select ${fn}(${keys.map((k,i)=>k+'=> $'+(i+1)).join(',')}) as r`,Object.values(args)))[0].r
    return {data,error:null}
  }
  const at=new Date().toISOString(), proof=consent(opts.phone,at)
  const res=await handleSiteLeadIntake(new Request('https://crm.invalid',{method:'POST',headers:{'x-intake-secret':env.SITE_LEAD_INTAKE_SECRET},
    body:JSON.stringify({nome:'Teste',whatsapp:opts.phone,pagina:'/vendedor',recebido:at,idem:'pilot-history',voice_consent:proof})}),{rpc},env)
  const lead=(await res.json()).lead_id as string
  assert.ok(lead)
  assert.equal((await q(`select count(*)::int n from whatsapp_messages where lead_id=$1 and direction='out'`,[lead]))[0].n,0)
  const store=supabaseJarvisStore({rpc,from:(t:string)=>pgQuery(q,t)} as unknown as Parameters<typeof supabaseJarvisStore>[0],env)
  const p=nyParts(new Date()), inWindow=nyWallToInstant(p.year,p.month,p.day,14) // Orlando 14h: janela normal do piloto
  let sends=0
  const deps:JarvisDeps={store,env,now:()=>inWindow,fetch:async()=>{sends++;return Response.json({success:true,result:{called:true,call_id:randomUUID()}})}}
  const enq=await enqueueJarvisCall({leadId:lead,buyerId:WDT},deps)
  const queued=(await q('select status from jarvis_call_queue where lead_id=$1',[lead])).map(r=>r.status)
  return {enq,queued,deps,lead,sends:()=>sends}
}
