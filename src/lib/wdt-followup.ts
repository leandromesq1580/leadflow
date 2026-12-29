import { createHash } from 'node:crypto'
import { jarvisConfig, DEFAULT_JARVIS_BASE_URL, safeFirstName, inCallWindow } from './jarvis-call'
import type { Env } from './wdt-voice'

import {commercialPhone,rollout,ticketHeaders,type ConsentRow} from './wdt-rollout'

type Rpc = { pendingConsent?:()=>Promise<ConsentRow[]>; rpc(name:string,args:Record<string,unknown>): PromiseLike<{data:unknown,error?:unknown}> }
type Job = { token:string; phone:string; name?:string; call_id:string }
type Transport = (url:string,init:RequestInit)=>Promise<Response>
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const clean=(x:unknown)=> typeof x==='string'?x.replace(/[<>\s]+/g,' ').slice(0,280).trim():''
const obj=(x:unknown):Record<string,unknown>=>x && typeof x==='object'&&!Array.isArray(x)? x as Record<string,unknown>:{}
export function followupConfig(env:Env) {
  const cfg=jarvisConfig(env)
  const candidates=(env.WDT_FOLLOWUP_PHONES||'').split(',').map(s=>s.trim())
  const read=!!cfg.token && cfg.baseUrl===DEFAULT_JARVIS_BASE_URL && (!env.VERCEL_ENV || env.VERCEL_ENV==='production')
  const active=read && cfg.enabled && env.WDT_FOLLOWUP_ENABLED==='1' && !!env.WDT_VOICE_V1_TEXT?.trim()
    && candidates.every(p=>/^\+1[2-9]\d{9}$/.test(p))
  const phones=active?candidates.filter(p=>!cfg.allowedDigits || cfg.allowedDigits.includes(p.slice(1))):[]
  return {cfg,read,phones}
}

const labels={declined:'Sem interesse. Retirado da lista.',do_not_contact:'Não contatar. Retirado da lista.',busy:'Ocupado.',no_answer:'Não atendeu ou caixa postal.',interested:'Interessado, sem reserva confirmada.',unknown:'Revisar manualmente. Sem nova ligação.',booked:'Demonstração confirmada.'}
export function followupOutcome(job:Job,response:unknown) {
  const r=obj(response), f=obj(r.followup), s=obj(r.scheduling), b=obj(s.booking)
  if(r.id!==job.call_id || r.to!==job.phone || f.version!==1 || !Number.isFinite(Date.parse(String(r.ended_at))) || !['failed','completed','no_response'].includes(String(r.status)))return null
  let state=typeof f.disposition==='string' && Object.prototype.hasOwnProperty.call(labels,f.disposition)?f.disposition as keyof typeof labels:'unknown'
  const refusal=state==='declined'||state==='do_not_contact'
  const start=typeof b.start==='string'?b.start:''
  const valid=state==='booked' && s.managed===true && !s.review_required && r.status==='completed' && b.status==='confirmed'
    && b.eventId===createHash('sha256').update('leandro\0'+job.call_id).digest('hex') && /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(start) && Date.parse(start)>Date.now()
  if(!refusal && !valid && (state==='booked'||s.review_required||s.booking))state='unknown'
  const receipt=valid?{status:'confirmed',start,eventId:b.eventId}:null
  const notes=[labels[state]]
  if(valid) notes.push(new Intl.DateTimeFormat('pt-BR',{timeZone:'America/New_York',dateStyle:'short',timeStyle:'short'}).format(new Date(start))+' (Orlando).')
  if(!refusal){
    if(typeof f.has_company==='boolean')notes.push(`Empresa nos EUA: ${f.has_company?'sim':'não'}.`)
    if(clean(f.challenge))notes.push('Desafio: '+clean(f.challenge))
    if(clean(f.callback_preference))notes.push('Retorno solicitado: '+clean(f.callback_preference))
  }
  return {state,receipt,note:notes.join(' ')}
}

// A trava SQL é consumida ANTES do único POST. Consultas de resultado nunca disparam voz.
export async function runFollowup(db:Rpc, env:Env, send:Transport=fetch, now=new Date()) {
  const {cfg,phones,read}=followupConfig(env)
  if(!read || !env.WDT_VOICE_V1_TEXT)return 'disabled'
  const rpc=async(fn:string,args:Record<string,unknown>)=>{
    const {data,error}=await db.rpc(fn,args)
    if(error) throw new Error('wdt_storage_failed')
    return data
  }
  const headers={Authorization:`Bearer ${cfg.token}`,'Content-Type':'application/json'}
  const req={headers,redirect:'error' as const,cache:'no-store' as const,signal:AbortSignal.timeout(9000)}
  const pending=await rpc('wdt_next',{}) as Job|null
  if(pending){
    if(!uuid.test(pending.call_id))return 'review'
    const r=await send(`${cfg.baseUrl}/api/calls/${pending.call_id}`,{...req,method:'GET'})
    const final=r.ok?followupOutcome(pending,await r.json()):null
    if(!final)return 'waiting'
    return await rpc('wdt_finish',{p_token:pending.token,p_state:final.state,p_call:null,p_note:final.note,p_receipt:final.receipt,p_expected:pending.call_id})?'finished':'review'
  }
  // Piloto somente EUA; janela conservadora comum inclusive Havaí, 14–19h59 Eastern no inverno; 15–19h59 no verão.
  const localHour=Number(new Intl.DateTimeFormat('en-US',{timeZone:'Pacific/Honolulu',hour:'2-digit',hourCycle:'h23'}).format(now))
  const commercial=new Set<string>()
  if (phones.length && rollout(env) && db.pendingConsent) {
    for (const row of await db.pendingConsent()) {
      const phone=commercialPhone(row,env,now)
      if (phone && !phones.includes(phone)) { phones.push(phone);commercial.add(phone) }
    }
  }
  // Leads por determinação do dono (DDDs Leste/Central, conferidos no SQL) abrem às 9h Central; os do site seguem a janela comum.
  const centralHour=Number(new Intl.DateTimeFormat('en-US',{timeZone:'America/Chicago',hour:'2-digit',hourCycle:'h23'}).format(now))
  const job=await rpc('wdt_claim',{p_phones:phones,p_open:!!phones.length && inCallWindow(now) && localHour>=9,p_east:!!phones.length && inCallWindow(now) && centralHour>=9,p_literal:env.WDT_VOICE_V1_TEXT}) as Job|null
  if(!job)return 'idle'
  let id:string|null=null
  if(phones.includes(job.phone))try{
    const parameters={to:job.phone,contact_name:safeFirstName(job.name),scheduling:true,lead_origin:'followup_no_answer',reason:'Retorno autorizado do cadastro WDT. Pergunte se ainda tem interesse no agente de vendas nos Estados Unidos. Ofereça uma demonstração e pergunte se tem empresa nos EUA e qual seu maior desafio. Respeite a recusa.'}
    const payload=JSON.stringify({tool_name:'make_call',parameters})
    const signed=ticketHeaders(commercial.has(job.phone)?env.WDT_BRIDGE_KEY:undefined,payload)
    const r=await send(`${cfg.baseUrl}/api/tools/execute`,{...req,headers:{...headers,...signed},method:'POST',body:payload})
    const body=r.ok?obj(await r.json()):{}, result=obj(body.result)
    if(body.success===true && result.called===true && typeof result.call_id==='string' && uuid.test(result.call_id))id=result.call_id
  }catch{/* POST ambíguo: não repetir. */}
  const state=id?'waiting':'uncertain'
  return await rpc('wdt_finish',{p_token:job.token,p_state:state,p_call:id,p_expected:null,p_receipt:null,p_note:id?null:'Disparo não confirmado. Revisar sem repetir.'})?state:'review'
}
