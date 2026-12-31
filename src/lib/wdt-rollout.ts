import {createHmac,randomBytes} from 'node:crypto'
import {parsePhoneNumberFromString} from 'libphonenumber-js/max'
import {authorizedVoice, WDT, type Env} from './wdt-voice'
import type {createAdminClient} from './supabase/admin'

type Db = ReturnType<typeof createAdminClient>
export type ConsentRow = {phone:string|null;consentedAt?:string;assignedTo:string|null}
// Opt-in beyond the explicit owner list. Never infer rollout from an empty setting.
export function rollout(env:Env) {
  const from=env.WDT_CONSENT_FROM || '', key=env.WDT_BRIDGE_KEY || ''
  if (env.VERCEL_ENV!=='production' || !env.JARVIS_TOKEN?.trim() || env.JARVIS_CALL_ENABLED!=='1' ||
      !env.WDT_VOICE_V1_TEXT?.trim() || env.WDT_FOLLOWUP_ENABLED!=='1' ||
      !/^\+1[2-9]\d{9}$/.test(env.WDT_FOLLOWUP_PHONES || '') ||
      env.JARVIS_CALL_ALLOWED_PHONES?.replace(/^\+/,'')!==env.WDT_FOLLOWUP_PHONES!.slice(1) ||
      !/^[a-f0-9]{64}$/.test(key) || !Number.isFinite(Date.parse(from)) || new Date(from).toISOString()!==from) return null
  return {from:Date.parse(from),key}
}
export function commercialPhone(row:ConsentRow,env:Env,now:Date) {
  const active=rollout(env),at=Date.parse(row.consentedAt || '')
  const tel='+'+String(row.phone || '').replace(/\D/g,'')
  if(!active || row.assignedTo!==WDT || !Number.isFinite(at) || at<active.from || at>now.getTime() ||
     now.getTime()-at>30*86400000 || !/^\+1[2-9]\d{9}$/.test(tel)) return null
  const number=parsePhoneNumberFromString(tel)
  return number?.country==='US' && number.isValid() ? tel : null
}
// This filter can only narrow eligibility. The private proof and opt-outs are checked
// again inside wdt_initial_allowed, wdt_manual_move and wdt_claim (086).
// `ownerPilot`: o telefone do piloto do dono (WDT_FOLLOWUP_PHONES, já exigido igual a JARVIS_CALL_ALLOWED_PHONES por rollout())
// é o número do próprio titular e SEMPRE terá cadastros de teste anteriores ao corte. Só para ele, e só quando o chamador
// pede (pedido "ligação agora"), o histórico anterior não descarta a prova. Qualquer outro telefone continua excluído.
export async function consentRows(db:Db,ids:string[],env:Env,opts:{ownerPilot?:boolean}={}):Promise<ConsentRow[]> {
  const active=rollout(env)
  if (!active || !ids.length) return []
  const {data,error}=await db.from('leads').select('id,phone_digits,assigned_to,raw_data,created_at')
    .in('id',ids).eq('assigned_to',WDT).eq('platform','site').gte('created_at',new Date(active.from).toISOString())
  if(error) throw Error('wdt_consent_read')
  const candidates=(data || []).flatMap(l=>{
    const phone='+'+l.phone_digits, raw=l.raw_data, v=raw?.voice_consent
    if (!authorizedVoice(v,phone,raw?.pagina,raw?.recebido,Date.parse(l.created_at),env.WDT_VOICE_V1_TEXT)) return []
    return [{phone,assignedTo:l.assigned_to,consentedAt:String(v.at)}]
  })
  // Cadastros anteriores à caixa do site só entram por determinação registrada do dono (087): prova privada, lida por RPC.
  const replies=await directedConsents(db,ids)
  if (!candidates.length) return replies
  // Previously registered numbers never enter via a second form submission.
  const {data:history,error:err}=await db.from('leads').select('phone_digits').eq('assigned_to',WDT)
    .in('phone_digits',candidates.map(c=>c.phone.slice(1))).lt('created_at',new Date(active.from).toISOString()).limit(1000)
  if(err || !history || history.length>=1000) throw Error('wdt_history_read')
  const pilot=opts.ownerPilot ? env.WDT_FOLLOWUP_PHONES : undefined
  return [...candidates.filter(c=>c.phone===pilot || !history.some(old=>old.phone_digits===c.phone.slice(1))),...replies]
}
async function directedConsents(db:Db,ids:string[]):Promise<ConsentRow[]> {
  if (typeof (db as {rpc?:unknown}).rpc!=='function') return []
  const {data,error}=await (db.rpc as (fn:string,args:Record<string,unknown>)=>PromiseLike<{data:unknown;error:unknown}>)('wdt_extra_consents',{p_leads:ids})
  if(error) throw Error('wdt_extra_read')
  const rows=Array.isArray(data)?data as {lead_id?:string;phone?:string;consented_at?:string}[]:[]
  return rows.filter(r=>ids.includes(String(r.lead_id)) && /^\+1[2-9]\d{9}$/.test(String(r.phone)))
    .map((r):ConsentRow=>({phone:String(r.phone),assignedTo:WDT,consentedAt:String(r.consented_at)}))
}
export async function pendingConsent(db:Db,env:Env) {
  const {data,error}=await db.from('wdt_followups').select('lead_id').eq('state','pending').order('moved').limit(100)
  if(error || !data || data.length===100) throw Error('wdt_pending_read')
  return consentRows(db,data.map(row=>row.lead_id),env)
}
export function ticketHeaders(key:string|undefined,body:string) {
  const headers:Record<string,string>={}
  if(key){
    const stamp=Date.now()+'.'+randomBytes(16).toString('hex')
    headers['x-wdt-call']=stamp+'.'+createHmac('sha256',key).update(`wdt-v1.${stamp}.${body}`).digest('hex')
  }
  return headers
}
