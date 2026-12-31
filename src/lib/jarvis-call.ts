import { CALL_NOW_ACTION } from './wdt-voice'
import { commercialPhone, consentRows, rollout, ticketHeaders } from './wdt-rollout'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Ligação do JARVIS (assistente de voz do Leandro) para cada lead NOVO do formulário /vendedor.
 *
 * Fluxo: o intake grava o lead e a inscrição na sequência "Primeiro Contato Leandro" → `enqueueJarvisCall`
 * registra 1 ligação por lead e SEGURA o 1º WhatsApp (due = hora da ligação + 2 h) → `attemptJarvisCall`
 * atende o pedido imediato comprovado ou respeita a janela normal; o cron `/api/cron/jarvis-calls` liga depois.
 *
 * Regras que não podem ser afrouxadas (relatório do JARVIS, 26/12/2026):
 *  - sucesso = `success === true` E `result.called === true` E `call_id`. HTTP 200 sozinho não basta;
 *  - `blocked: needs_confirmation` = NÃO disparada. Nunca repetir para "simular o sim";
 *  - o JARVIS bloqueia 60 s entre QUALQUER duas ligações da conta → uma por vez, ≥ 65 s entre elas;
 *  - timeout / resposta ambígua = resultado INCERTO: nunca repete (poderia duplicar a ligação);
 *  - nome do lead vai para o briefing falado pela IA: só o primeiro nome, só letras (anti prompt-injection);
 *  - falha NUNCA quebra o intake: tudo aqui devolve resultado, não lança.
 */

export const WDT_BUYER_ID = '00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f'
/** Sequência "Primeiro Contato Leandro" (1 step, delay 0). Trocável por JARVIS_CALL_SEQUENCE_ID. */
export const FOLLOWUP_SEQUENCE_ID = '1436626d-dc57-4782-990e-c5496317802a'
export const DEFAULT_JARVIS_BASE_URL = 'https://leandro.jarvis4you.app'
export const CALL_TIME_ZONE = 'America/New_York'
export const CALL_WINDOW = { startHour: 9, endHour: 20 } // 9:00 ≤ hora < 20:00
export const SLOT_HOURS = [10, 11, 14, 15, 16] as const
export const MIN_SLOT_LEAD_MS = 3 * 3_600_000
export const FOLLOWUP_AFTER_CALL_SECONDS = 2 * 3600
export const CALL_SPACING_SECONDS = 65
export const HTTP_TIMEOUT_MS = 15_000

type Env = Record<string, string | undefined>
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type JarvisConfig = { enabled: boolean; token: string | null; baseUrl: string; sequenceId: string; allowedDigits: string[] | null; liveScheduling?: string }

export function jarvisConfig(env: Env): JarvisConfig {
  const token = (env.JARVIS_TOKEN || '').trim()
  const rawBase = (env.JARVIS_BASE_URL || '').trim() || DEFAULT_JARVIS_BASE_URL
  let baseUrl = DEFAULT_JARVIS_BASE_URL
  try { const u = new URL(rawBase); if (u.protocol === 'https:') baseUrl = u.origin } catch { /* mantém o padrão */ }
  const seq = (env.JARVIS_CALL_SEQUENCE_ID || '').trim()
  // Trava de segurança de teste/preview: com a lista preenchida, só liga para esses números.
  const allowed = (env.JARVIS_CALL_ALLOWED_PHONES || '').split(',').map(s => s.replace(/\D/g, '')).filter(Boolean)
  return {
    enabled: (env.JARVIS_CALL_ENABLED || '').trim() === '1' &&
      (!env.WDT_CONSENT_FROM || (!!rollout(env) && baseUrl===DEFAULT_JARVIS_BASE_URL)),
    token: token || null,
    baseUrl,
    sequenceId: UUID.test(seq) ? seq : FOLLOWUP_SEQUENCE_ID,
    allowedDigits: allowed.length ? allowed : null,
    ...(env.JARVIS_LIVE_SCHEDULING ? { liveScheduling: env.JARVIS_LIVE_SCHEDULING.trim() } : {}),
  }
}

// ───────────────────────── Tempo (America/New_York) ─────────────────────────

type NyParts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number } // weekday 0=dom
const nyFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: CALL_TIME_ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})
export function nyParts(date: Date): NyParts {
  const p: Record<string, number> = {}
  for (const x of nyFormatter.formatToParts(date)) if (x.type !== 'literal') p[x.type] = Number(x.value)
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, weekday }
}

/** Instante UTC de um relógio de parede de Nova York (resolve horário de verão). */
export function nyWallToInstant(year: number, month: number, day: number, hour: number, minute = 0): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  let guess = wall
  for (let i = 0; i < 3; i++) {
    const p = nyParts(new Date(guess))
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
    guess += wall - shown
  }
  return new Date(guess)
}

export function inCallWindow(now: Date): boolean {
  const { hour } = nyParts(now)
  return hour >= CALL_WINDOW.startHour && hour < CALL_WINDOW.endHour
}

/** Se já estamos na janela, `now`; senão o próximo 9:00 de Orlando (hoje, se ainda não deu 9h). */
export function nextCallWindowStart(now: Date): Date {
  if (inCallWindow(now)) return now
  const p = nyParts(now)
  const today = Date.UTC(p.year, p.month - 1, p.day)
  const target = p.hour < CALL_WINDOW.startHour ? today : today + 86_400_000
  const t = new Date(target)
  return nyWallToInstant(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), CALL_WINDOW.startHour)
}

// No reliable recipient time zone is captured. Use the shared US window for non-pilot calls.
export function nextCommercialWindow(now:Date) {
  const next=nextCallWindowStart(now)
  const h=Number(new Intl.DateTimeFormat('en-US',{timeZone:'Pacific/Honolulu',hourCycle:'h23',hour:'2-digit'}).format(next))
  if (h>=9) return next
  const start=new Date(next)
  start.setUTCHours(19,0,0,0)
  return start
}

const WEEKDAY_NAMES = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']
export type CallSlot = { start: Date; spoken: string }

function spokenHour(hour: number): string {
  if (hour < 12) return `${hour} da manhã`
  return `${hour - 12} da tarde`
}

/** Próximos `count` horários de demo: 10/11/14/15/16h, seg–sex, Orlando, ≥ 3 h de antecedência. */
export function computeSlots(now: Date, count = 2): CallSlot[] {
  const base = nyParts(now)
  const todayMs = Date.UTC(base.year, base.month - 1, base.day)
  const out: CallSlot[] = []
  for (let offset = 0; offset < 21 && out.length < count; offset++) {
    const day = new Date(todayMs + offset * 86_400_000)
    const weekday = day.getUTCDay()
    if (weekday === 0 || weekday === 6) continue
    if (offset === 0 && base.hour >= 14) continue // passou das 14h: começa no próximo dia útil
    for (const hour of SLOT_HOURS) {
      if (out.length >= count) break
      const start = nyWallToInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour)
      if (start.getTime() - now.getTime() < MIN_SLOT_LEAD_MS) continue
      const dd = String(day.getUTCDate()).padStart(2, '0')
      const mm = String(day.getUTCMonth() + 1).padStart(2, '0')
      const lead = offset === 0 ? 'hoje, ' : offset === 1 ? 'amanhã, ' : ''
      out.push({ start, spoken: `${lead}${WEEKDAY_NAMES[weekday]} ${dd}/${mm}, às ${spokenHour(hour)}` })
    }
  }
  return out
}

// ───────────────────────── Briefing ─────────────────────────

/** Primeiro nome só com letras (e hífen/apóstrofo), até 30 caracteres. Texto livre do lead nunca entra no briefing. */
export function safeFirstName(name: string | null | undefined): string {
  const first = (name || '').normalize('NFC').trim().split(/\s+/)[0] || ''
  const clean = first.replace(/[^\p{L}'’-]/gu, '').replace(/^[-'’]+|[-'’]+$/g, '').slice(0, 30)
  return clean || 'cliente'
}

/**
 * Briefing do intake WDT, enviado somente no `reason` do make_call.
 * O cadastro comprova contato, não clique em anúncio: sem proveniência verificada,
 * sempre usar a abertura de cadastro. Não interpolar UTM ou texto livre como prova.
 * computeSlots é apenas uma heurística local; não comprova disponibilidade e não
 * entra neste briefing. Consulta e reserva em conversa são responsabilidade do JARVIS.
 */
function legacyBriefing(name: string | null | undefined, now: Date): string {
  const nome = safeFirstName(name)
  const slots = computeSlots(now, 2)
  const horarios = slots.map(s => s.spoken).join(' ou ')
  return `${nome} acabou de preencher o formulário do site da WDT pedindo para ver o Vendedor 24/7 funcionando. `
    + `Leandro quer marcar com ${nome} uma demonstração gratuita de 30 minutos, online pelo Google Meet, em português, `
    + `onde ele mostra o vendedor de IA atendendo um cliente em inglês e marcando visita, como se fosse da empresa de ${nome}. `
    + `Horários que Leandro pode (horário de Orlando/Flórida): ${horarios}. `
    + 'Se nenhum servir, aceitar outro horário de segunda a sexta entre 10h e 17h de Orlando, a partir de amanhã. '
    + 'Confirmar o dia e a hora combinados em voz alta. Leandro manda o link da reunião pelo WhatsApp depois. '
    + 'Se perguntarem preço ou detalhes técnicos, dizer que o Leandro explica na demonstração. '
    + 'Se a pessoa não puder falar agora, perguntar o melhor horário para o Leandro retornar.'
}

export function buildBriefing(name: string | null | undefined, now: Date): string {
  const nome = safeFirstName(name)
  const p = nyParts(now)
  const hoje = `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}/${p.year}`
  return `${nome} deixou seu contato no formulário do site da WDT para conhecer o agente de vendas nos Estados Unidos. `
    + `Referência de data desta ligação: ${hoje}, Orlando (${CALL_TIME_ZONE}); não é limite de agendamento. `
    + 'Português brasileiro, frases curtas e tom cordial; roteiro é guia, não monólogo. Ouvir até a pessoa terminar e responder à dúvida antes de retomar o agendamento. '
    + `Abertura: "Oi, ${nome}, tudo bem? Eu sou a Jarvis, assistente de inteligência artificial do Leandro Mesquita. Esta ligação é gravada. `
    + 'Você deixou seu contato para conhecer nosso agente de vendas nos Estados Unidos. Pode falar um minutinho?" '
    + 'Neste cadastro a origem em anúncio não está comprovada: não afirmar que a pessoa clicou ou veio de anúncio. '
    + 'Se recusar, encerrar gentilmente, sem insistir. Se não puder falar agora, respeitar e não forçar o agendamento. '
    + 'Se perguntar sobre o agente: "É um assistente de inteligência artificial para ajudar sua empresa a conversar com potenciais clientes e combinar reuniões. '
    + 'Esta ligação é um exemplo de uma dessas funções. Na demonstração, o Leandro mostra como isso pode funcionar no seu negócio." '
    + 'Não prometer vendas garantidas, recursos não verificados, idiomas não configurados ou integração universal. '
    + 'Se perguntar quem é Leandro: "O Leandro Mesquita trabalha com tecnologia, marketing e vendas há mais de 15 anos e mora em Orlando. '
    + 'Ele ajuda empresas a aplicar inteligência artificial no atendimento e no processo comercial. Vai ser um prazer para ele conhecer seu negócio e atender você." '
    + 'Se perguntarem preço ou detalhes técnicos não verificados, dizer que o Leandro explica na demonstração. '
    + 'Convidar para uma demonstração gratuita de 30 minutos. Consultar a agenda real durante a conversa antes de oferecer duas opções disponíveis, no horário de Orlando. '
    + 'As duas opções são sugestões, não limites: aceitar outra data, inclusive semanas ou meses à frente. Não restringir a um único dia nem à semana atual. '
    + 'Para data futura: "Claro. Qual dia e horário ficam melhores para você?" Esclarecer "mês que vem" ou "daqui a algumas semanas" até obter data exata, com ano e fuso quando necessário. '
    + 'Consultar a agenda para a data solicitada, respeitando duração e horários de atendimento configurados. Se estiver ocupada, oferecer alternativas próximas à preferência, sem voltar obrigatoriamente ao primeiro dia sugerido. '
    + 'Com disponibilidade verificada e concordância explícita do prospect, criar a reserva durante a conversa e só confirmar depois de a ferramenta retornar sucesso. '
    + 'Revalidar a disponibilidade no momento da criação e evitar duplicidade; consulta anterior não garante reserva. Repetir data completa, hora e fuso de Orlando, considerando o horário de verão da data escolhida. '
    + 'Se a integração não permitir consultar e reservar durante a conversa, ou se a consulta ou reserva falhar, registrar apenas como preferência pendente e dizer claramente que precisa confirmar. '
    + 'Nunca fingir consulta, afirmar indisponibilidade sem consultar ou dizer que está marcado sem confirmação do calendário. Não prometer criação pós-chamada como confirmação certa. Consentimento em conversar não é confirmação de agendamento. '
    + 'Antes de encerrar: "Para o Leandro já conhecer um pouco de você: você já tem empresa aqui nos Estados Unidos?" Esperar a resposta. '
    + 'Se tem empresa: "E qual é o maior desafio que você está enfrentando hoje no seu negócio?" Se ainda não tem: "E qual é o maior desafio para começar?" '
    + 'Não repetir perguntas já respondidas. Uma pergunta por vez; esperar e reconhecer a resposta, sem consultoria longa. Não tornar as respostas condição para agendar. Se estiver com pressa, dispensar as perguntas. '
    + `Com reserva confirmada: "Obrigada, ${nome}. Foi um prazer conversar com você. Ficou combinado [data e hora de Orlando]. Tenha um ótimo dia!" Substituir os colchetes apenas pelos dados da reserva confirmada. `
    + `Sem reserva confirmada: "Obrigada, ${nome}. Foi um prazer conversar com você. Seu horário ainda precisa ser confirmado. Tenha um ótimo dia!" `
    + 'Se recusou o convite ou não quis agendar, despedir-se gentilmente sem sugerir que há um horário pendente. Não prometer envio de mensagem, link ou retorno que não esteja implementado e autorizado.'
}

// ───────────────────────── Chamada HTTP ─────────────────────────

export type CallResult =
  | { kind: 'called'; callId: string; response: Record<string, unknown> }
  | { kind: 'not_called'; outcome: string; response: Record<string, unknown> }
  | { kind: 'uncertain'; outcome: string; response: Record<string, unknown> }

type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/** Texto curto, sem sequências que pareçam telefone — nada de PII no registro nem no log. */
const scrub = (v: unknown): string | null =>
  typeof v === 'string' ? v.replace(/\+?\d[\d\s().-]{6,}\d/g, '[num]').replace(/\s+/g, ' ').slice(0, 200) : null

const NEVER_REACHED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])

export async function requestJarvisCall(
  cfg: JarvisConfig, input: { phone: string; name: string | null; now: Date; bridgeKey?:string }, fetchImpl: FetchLike = fetch,
): Promise<CallResult> {
  if (!cfg.token) return { kind: 'not_called', outcome: 'no_token', response: {} }
  // Only the rollout selector can switch the script AND scheduler on together.
  // Never suppress or add a call based on this flag. Missing/malformed = previous flow.
  const rollout = cfg.liveScheduling || ''
  const live = !!input.bridgeKey || rollout === 'all' || (/^\+[1-9]\d{7,14}$/.test(rollout) && rollout === input.phone)
  const body = JSON.stringify({
    tool_name: 'make_call',
    parameters: {
      to: input.phone, contact_name: safeFirstName(input.name),
      ...(live ? { reason: buildBriefing(input.name, input.now), scheduling: true, lead_origin: 'registration' }
        : { reason: legacyBriefing(input.name, input.now) }),
    },
  })
  let res: Response
  try {
    res = await fetchImpl(`${cfg.baseUrl}/api/tools/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json', ...ticketHeaders(input.bridgeKey,body) }, // sem Origin
      body, redirect: 'manual', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
  } catch (err) {
    const e = err as { name?: string; cause?: { code?: string } }
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return { kind: 'uncertain', outcome: 'timeout', response: {} }
    if (e?.cause?.code && NEVER_REACHED.has(e.cause.code)) return { kind: 'not_called', outcome: 'network_unreachable', response: {} }
    return { kind: 'uncertain', outcome: 'network_error', response: {} }
  }
  const http = res.status
  if (http >= 300 && http < 400) return { kind: 'not_called', outcome: 'http_redirect', response: { http } }
  if (http === 502 || http === 503 || http === 504) return { kind: 'uncertain', outcome: `http_${http}`, response: { http } }
  let data: { success?: unknown; result?: Record<string, unknown>; error?: unknown; blocked?: unknown } | null = null
  try { data = await res.json() } catch { data = null }
  const r = (data && typeof data.result === 'object' && data.result) || {}
  const safe: Record<string, unknown> = {
    http, success: data?.success === true, called: r.called === true,
    call_id: typeof r.call_id === 'string' ? r.call_id.slice(0, 80) : null,
    blocked: scrub(data?.blocked ?? r.blocked), error: scrub(r.error ?? data?.error),
  }
  if (http >= 400) return { kind: 'not_called', outcome: `http_${http}`, response: safe }
  if (data === null) return { kind: 'uncertain', outcome: 'invalid_json', response: safe }
  const callId = typeof r.call_id === 'string' ? r.call_id.trim() : ''
  if (data.success === true && r.called === true && callId) return { kind: 'called', callId: callId.slice(0, 80), response: safe }
  if (data.success === true && r.called === true) return { kind: 'uncertain', outcome: 'called_without_id', response: safe }
  const blocked = String(safe.blocked || '')
  if (blocked.includes('needs_confirmation')) return { kind: 'not_called', outcome: 'needs_confirmation', response: safe }
  return { kind: 'not_called', outcome: r.called === false ? 'called_false' : 'success_false', response: safe }
}

// ───────────────────────── Armazenamento ─────────────────────────

export type JarvisLead = { callNow?:boolean; consentedAt?:string; name: string | null; phone: string | null; assignedTo: string | null }
export type FinishInput = { leadId: string; sequenceId: string; status: 'called' | 'failed' | 'uncertain'; outcome: string; callId: string | null; response: Record<string, unknown>; followupSeconds: number | null }
export interface JarvisStore {
  getLead(leadId: string): Promise<JarvisLead | null>
  enqueue(a: { leadId: string; buyerId: string; sequenceId: string; dueAt: Date; holdUntil: Date }): Promise<boolean>
  claim(a: { leadId: string; sequenceId: string }): Promise<{ claimed: boolean; reason?: string }>
  defer(a: { leadId: string; sequenceId: string; dueAt: Date; holdUntil: Date }): Promise<boolean>
  finish(a: FinishInput): Promise<boolean>
  listDue(now: Date, limit: number): Promise<string[]>
}
export type JarvisDeps = { env: Env; now: () => Date; fetch: FetchLike; store: JarvisStore }

type Db = ReturnType<typeof createAdminClient>
export function supabaseJarvisStore(db: Db = createAdminClient(), env: Env = process.env): JarvisStore {
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await db.rpc(fn, args)
    if (error) throw new Error(`${fn}: ${error.code || ''} ${error.message || ''}`.trim())
    return data
  }
  return {
    async getLead(leadId) {
      const { data, error } = await db.from('leads').select('name, phone, assigned_to, raw_data').eq('id', leadId).maybeSingle()
      if (error) throw new Error('lead_read_failed')
      // Prova em tabela privada do intake autenticado, nunca apenas pelo texto editável do lead.
      const callNow = data?.raw_data?.voice_consent?.action === CALL_NOW_ACTION
      if (data?.assigned_to === WDT_BUYER_ID && (env.WDT_VOICE_V1_TEXT || env.WDT_FOLLOWUP_ENABLED === '1' || data.raw_data?.voice_consent !== undefined)) {
        const phone = '+' + String(data.phone || '').replace(/\D/g, '')
        if (!callNow && await rpc('wdt_initial_allowed', { p_lead: leadId, p_phone: phone }) !== true) return null
      }
      if (!data) return null
      const lead={name:data.name ?? null, phone:data.phone ?? null, assignedTo:data.assigned_to ?? null}
      if (rollout(env) && data.assigned_to===WDT_BUYER_ID) {
        const [proof]=await consentRows(db,[leadId],env,{ownerPilot:callNow})
        if (proof && proof.phone===data.phone) {
          // Última leitura: confirmação privada do botão, telefone, mensagem e etapa.
          if (callNow) {
            if (proof.consentedAt !== data.raw_data.voice_consent.at || await rpc('wdt_call_now_allowed', {
              p_lead:leadId, p_phone:proof.phone, p_proof:data.raw_data.voice_consent,
            }) !== true) return null
            return {...lead,consentedAt:proof.consentedAt,callNow:true}
          }
          return {...lead,consentedAt:proof.consentedAt}
        }
      }
      return callNow ? null : lead
    },
    async enqueue(a) {
      return (await rpc('enqueue_jarvis_call', { p_lead: a.leadId, p_buyer: a.buyerId, p_due: a.dueAt.toISOString(), p_sequence: a.sequenceId, p_hold_until: a.holdUntil.toISOString() })) === true
    },
    async claim(a) {
      const r = (await rpc('claim_jarvis_call', { p_lead: a.leadId, p_sequence: a.sequenceId, p_gap_seconds: CALL_SPACING_SECONDS, p_hold_seconds: FOLLOWUP_AFTER_CALL_SECONDS })) as { claimed?: boolean; reason?: string } | null
      return { claimed: r?.claimed === true, reason: r?.reason }
    },
    async defer(a) {
      return (await rpc('defer_jarvis_call', { p_lead: a.leadId, p_sequence: a.sequenceId, p_due: a.dueAt.toISOString(), p_hold_until: a.holdUntil.toISOString() })) === true
    },
    async finish(a) {
      return (await rpc('finish_jarvis_call', { p_lead: a.leadId, p_sequence: a.sequenceId, p_status: a.status, p_outcome: a.outcome, p_call_id: a.callId, p_response: a.response, p_followup_seconds: a.followupSeconds })) === true
    },
    async listDue(now, limit) {
      const { data, error } = await db.from('jarvis_call_queue').select('lead_id').eq('status', 'pending').lte('due_at', now.toISOString()).order('due_at').limit(limit)
      if (error) throw new Error('queue_read_failed')
      return (data || []).map(r => r.lead_id as string)
    },
  }
}

export function defaultJarvisDeps(): JarvisDeps {
  return { env: process.env, now: () => new Date(), fetch: (url, init) => fetch(url, init), store: supabaseJarvisStore() }
}

// ───────────────────────── Orquestração ─────────────────────────

const E164 = /^\+[1-9]\d{7,14}$/
const log = (event: string, extra: Record<string, unknown> = {}) => console.warn(`[jarvis-call] ${event}`, extra)
/** Só id do lead (UUID) e códigos — nunca telefone, nome, token ou corpo da resposta. */
const errCode = (err: unknown) => String((err as Error)?.message || 'error').replace(/\+?\d[\d\s().-]{6,}\d/g, '[num]').slice(0, 120)

export type EnqueueResult = { enqueued: boolean; reason: string }

// O pedido “agora” vale por cinco minutos (mesmo prazo do intake), só na primeira
// tentativa comercial. Não libera ligações de piloto, resgates ou retornos manuais.
function immediate(lead: JarvisLead | null, env: Env, cfg: JarvisConfig, now: Date) {
  if (!lead?.callNow || !lead.consentedAt || cfg.baseUrl !== DEFAULT_JARVIS_BASE_URL) return false
  const phone = commercialPhone(lead, env, now)
  return !!phone && !!cfg.allowedDigits && !cfg.allowedDigits.includes(phone.slice(1))
    && now.getTime() - Date.parse(lead.consentedAt) <= 300_000
}

/** Chamado no afterCreate do intake (só `created === true`). Nunca lança. */
export async function enqueueJarvisCall(created: { leadId: string; buyerId: string }, deps: JarvisDeps): Promise<EnqueueResult> {
  try {
    const cfg = jarvisConfig(deps.env)
    if (!cfg.enabled) return { enqueued: false, reason: 'disabled' }
    if (created.buyerId !== WDT_BUYER_ID) return { enqueued: false, reason: 'not_wdt_buyer' }
    if (!cfg.token) { log('jarvis_call_skipped: no token', { lead: created.leadId }); return { enqueued: false, reason: 'no_token' } }
    const lead = await deps.store.getLead(created.leadId)
    if (!lead || lead.assignedTo !== created.buyerId) return { enqueued: false, reason: 'lead_not_found' }
    const digits = (lead.phone || '').replace(/\D/g, '')
    if (!E164.test(`+${digits}`)) return { enqueued: false, reason: 'invalid_phone' }
    if (cfg.allowedDigits && !cfg.allowedDigits.includes(digits) && !(cfg.baseUrl===DEFAULT_JARVIS_BASE_URL && commercialPhone(lead,deps.env,deps.now()))) return { enqueued: false, reason: 'phone_not_allowed' }
    const now = deps.now()
    const dueAt = immediate(lead, deps.env, cfg, now) ? now
      : cfg.allowedDigits && !cfg.allowedDigits.includes(digits) ? nextCommercialWindow(now) : nextCallWindowStart(now)
    const holdUntil = new Date(dueAt.getTime() + FOLLOWUP_AFTER_CALL_SECONDS * 1000)
    const ok = await deps.store.enqueue({ leadId: created.leadId, buyerId: created.buyerId, sequenceId: cfg.sequenceId, dueAt, holdUntil })
    return { enqueued: ok, reason: ok ? (dueAt.getTime() > now.getTime() ? 'scheduled_next_window' : 'queued') : 'already_queued' }
  } catch (err) {
    log('enqueue_failed', { lead: created.leadId, error: errCode(err) })
    return { enqueued: false, reason: 'error' }
  }
}

export type AttemptResult = 'disabled' | 'deferred' | 'spacing' | 'not_pending' | 'called' | 'failed' | 'uncertain' | 'error'

/** Tenta ligar agora para um lead da fila. Idempotente (claim atômico) e nunca lança. */
export async function attemptJarvisCall(leadId: string, deps: JarvisDeps): Promise<AttemptResult> {
  let claimed = false
  const cfg = jarvisConfig(deps.env)
  try {
    if (!cfg.enabled || !cfg.token) return 'disabled'
    const now = deps.now()
    const checkWindow=rollout(deps.env) && nextCommercialWindow(now)>now
    const candidate=checkWindow ? await deps.store.getLead(leadId) : null
    const tooEarly=candidate && !cfg.allowedDigits?.includes((candidate.phone||'').replace(/\D/g,''))
    if ((!inCallWindow(now) || tooEarly) && !immediate(candidate, deps.env, cfg, now)) {
      const dueAt = tooEarly ? nextCommercialWindow(now) : nextCallWindowStart(now)
      await deps.store.defer({ leadId, sequenceId: cfg.sequenceId, dueAt, holdUntil: new Date(dueAt.getTime() + FOLLOWUP_AFTER_CALL_SECONDS * 1000) })
      return 'deferred'
    }
    const c = await deps.store.claim({ leadId, sequenceId: cfg.sequenceId })
    if (!c.claimed) return c.reason === 'spacing' ? 'spacing' : 'not_pending'
    claimed = true

    const lead = await deps.store.getLead(leadId)
    const dialAt = deps.now()
    const digits = (lead?.phone || '').replace(/\D/g, '')
    let result: CallResult
    if (!lead || lead.assignedTo !== WDT_BUYER_ID || !E164.test(`+${digits}`)) {
      result = { kind: 'not_called', outcome: 'invalid_lead', response: {} }
    } else if (cfg.allowedDigits && !cfg.allowedDigits.includes(digits) && cfg.baseUrl===DEFAULT_JARVIS_BASE_URL && commercialPhone(lead,deps.env,now)) {
      if (nextCommercialWindow(dialAt)>dialAt && !immediate(lead,deps.env,cfg,dialAt)) result={kind:'not_called',outcome:'outside_window',response:{}}
      else result=await requestJarvisCall(cfg,{phone:`+${digits}`,name:lead.name,now,bridgeKey:deps.env.WDT_BRIDGE_KEY},deps.fetch)
    } else if (cfg.allowedDigits && !cfg.allowedDigits.includes(digits)) {
      result = { kind: 'not_called', outcome: 'phone_not_allowed', response: {} }
    } else if (!inCallWindow(dialAt)) {
      result = { kind: 'not_called', outcome: 'outside_window', response: {} }
    } else {
      result = await requestJarvisCall(cfg, { phone: `+${digits}`, name: lead.name, now: deps.now() }, deps.fetch)
    }
    const base = { leadId, sequenceId: cfg.sequenceId, response: result.response }
    const done =
      result.kind === 'called' ? { ...base, status: 'called' as const, outcome: 'called', callId: result.callId, followupSeconds: FOLLOWUP_AFTER_CALL_SECONDS }
      : result.kind === 'not_called' ? { ...base, status: 'failed' as const, outcome: result.outcome, callId: null, followupSeconds: 0 }
      : { ...base, status: 'uncertain' as const, outcome: result.outcome, callId: null, followupSeconds: null }
    claimed = false // daqui em diante o resultado já está decidido; falha ao gravar é tratada abaixo
    try { await deps.store.finish(done) }
    catch (err) { log('finish_failed', { lead: leadId, status: done.status, error: errCode(err) }) }
    if (done.status !== 'called') log('call_not_confirmed', { lead: leadId, status: done.status, outcome: done.outcome })
    return done.status
  } catch (err) {
    log('attempt_failed', { lead: leadId, error: errCode(err) })
    // Reservou a vez mas não sabemos se ligou: marca incerto (nunca repete; WhatsApp segue a espera de 2 h).
    if (claimed) {
      try { await deps.store.finish({ leadId, sequenceId: cfg.sequenceId, status: 'uncertain', outcome: 'internal_error', callId: null, response: {}, followupSeconds: null }) } catch { /* o claim 'calling' vira 'uncertain' sozinho em 3 min */ }
    }
    return 'error'
  }
}

/** Cron (1/min): liga para o próximo da fila que já venceu. No máximo uma ligação real por execução. */
export async function drainJarvisCalls(deps: JarvisDeps, maxLooks = 5): Promise<{ looked: number; results: AttemptResult[] }> {
  const cfg = jarvisConfig(deps.env)
  if (!cfg.enabled || !cfg.token) return { looked: 0, results: [] }
  const results: AttemptResult[] = []
  let ids: string[] = []
  try { ids = await deps.store.listDue(deps.now(), maxLooks) } catch (err) { log('list_failed', { error: errCode(err) }); return { looked: 0, results } }
  for (const id of ids) {
    const r = await attemptJarvisCall(id, deps)
    results.push(r)
    if (r === 'called' || r === 'failed' || r === 'uncertain' || r === 'spacing' || r === 'error') break
  }
  return { looked: ids.length, results }
}
