/**
 * Agente "Vendedor 24/7" dentro do LeadFlow — só para o canal do Leandro (863-280-8023).
 *
 * Camadas, de fora para dentro (todas falham FECHADO: na dúvida, não responde):
 *   1. `settings.vendedor247.enabled` precisa ser `true` (sem a linha = desligado).
 *   2. Filtro puro (`core/filter.decide`) roda ANTES de qualquer IA e antes de guardar texto.
 *   3. Modo teste (padrão): nada sai para lead real; grava "enviaria" em vendedor247_outbox.
 *      Só `mode:'live'`, ou número na `allowlist`, envia de verdade.
 * Respostas a lead saem SOMENTE pela bridge do dono (sem bridge reserva, sem repetir envio).
 */
import { getBridgeForBuyer } from '@/lib/wa-bridge'
import { sendWhatsApp } from '@/lib/notifications'
import { SITE_LEAD_FORM } from '@/lib/site-lead-intake'
import { whatsAppPhoneVariants, whatsAppStoredPhoneVariants } from '@/lib/wa-conversation-routing'
import { V247_OWNER_BUYER_ID, V247_SETTINGS_KEY, parseSettings, coreConfig, type V247Settings } from './config'
import { createMemoryStore, loadConvs, flush, last4, readHistory, writeHistory, type StoreDb, type Conv, type MemoryStore } from './store'
// Núcleo (JS, testado com 12 conversas simuladas).
import { createAgent } from './core/agent.js'
import { decide } from './core/filter.js'
import { openaiLLM, isTimeBudget } from './core/llm.js'
import { makeCalendar, fakeCalendar } from './core/calendar.js'
import { samePhone } from './core/phone.js'

const HOUR = 3600e3
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')

// ---------- orçamento de tempo ----------
// Rotas têm maxDuration = 120 s. Nada aqui passa de ~95 s: o turno que não couber VOLTA para a fila (nada enviado, nada perdido)
// e o resto do cron fica para o próximo minuto.
export const V247_RUN_BUDGET_MS = 90_000 // cron: prazo total de uma execução
export const V247_TURN_BUDGET_MS = 60_000 // um turno (1 telefone) nunca passa disso
export const V247_TICK_RESERVE_MS = 15_000 // sobra para follow-ups/lembretes depois da fila
export const V247_MIN_TURN_MS = 20_000 // com menos que isso de prazo, nem começa um turno novo
export const V247_TICK_STOP_MS = 8_000 // follow-ups: não manda mais nada com menos que isso

export type LlmLike = { complete: (a: { system: string; messages: unknown[]; deadline?: number }) => Promise<{ content: string; toolCalls: { id: string; name: string; args: Record<string, unknown> }[] }> }
export type Deps = {
  llm?: LlmLike; cal?: unknown; send?: (phone: string, text: string) => Promise<boolean>; now?: number
  /** Relógio de PAREDE (ms) para prazos; padrão Date.now. Injetável nos testes. */
  clock?: () => number
  /** Prazo ABSOLUTO (relógio de parede) para o que for processado; padrão = agora + V247_TURN_BUDGET_MS. */
  deadline?: number
  /** Só runCron: duração total do orçamento (padrão V247_RUN_BUDGET_MS). */
  budgetMs?: number
}
type FormLead = { whatsapp: string; recebido: string; nome: string | null; empresa: string }
type LeadRow = { form_name: string | null; created_at: string; name: string | null; archived: boolean | null }
type BuyerRow = { phone: string | null; whatsapp: string | null }
type OutRow = { body: string; sent_at: string }
type Pending = { text: string; type?: string; name?: string; t: number; first?: boolean }
type BridgeDb = Parameters<typeof getBridgeForBuyer>[0]

export async function loadSettings(db: StoreDb): Promise<V247Settings> {
  const { data } = await db.from('settings').select('value').eq('key', V247_SETTINGS_KEY).maybeSingle()
  return parseSettings(data?.value)
}

const isReal = (s: V247Settings, phone: string) => s.mode === 'live' || s.allowlist.some(a => samePhone(a, phone))

/** Monta o agente com envio/aviso/agenda coerentes com o modo. */
function build(db: StoreDb, s: V247Settings, store: MemoryStore, over: Deps = {}, deadline?: number) {
  const cfg = coreConfig(s)
  const send = async (phone: string, text: string, meta: { tipo?: string } = {}) => {
    const real = isReal(s, phone)
    const base = { phone_last4: last4(phone), kind: 'lead' as const, mode: s.mode, tipo: meta.tipo, chars: text.length, text }
    if (!real) { store.outboxPush({ ...base, sent: false }); return }
    let ok = false
    if (over.send) ok = await over.send(phone, text)
    else {
      const bridge = await getBridgeForBuyer(db as unknown as BridgeDb, V247_OWNER_BUYER_ID)
      if (!bridge) throw new Error('v247_sem_bridge_do_dono')
      ok = await sendWhatsApp(phone, text, bridge, { noFallback: true, noReplay: true })
    }
    store.outboxPush({ ...base, sent: ok })
    if (!ok) throw new Error('v247_envio_nao_confirmado')
  }
  let current = ''
  const notifyOwner = async (text: string) => {
    const real = s.mode === 'live' || (current && isReal(s, current))
    store.outboxPush({ phone_last4: null, kind: 'aviso', mode: s.mode, sent: !!real, chars: text.length, text })
    if (!real) return
    if (over.send) { await over.send(s.notifyTo, text); return }
    await sendWhatsApp(s.notifyTo, text) // canal de avisos de sempre (com a reserva dele)
  }
  const forPhone = (phone: string) => {
    current = phone
    const real = isReal(s, phone)
    const cal = over.cal ?? (real ? makeCalendar(cfg.calendar) : fakeCalendar([]))
    const llm = over.llm ?? openaiLLM(cfg.llm)
    return createAgent({ cfg, store, llm, cal, send, notifyOwner, formLeads: () => formLeadsBuf, simulated: !real, deadline, clock: over.clock, shouldStop })
  }
  let formLeadsBuf: FormLead[] = []
  const clock = over.clock ?? Date.now
  // follow-ups/lembretes: não começa mais um envio perto do fim do prazo da execução
  const shouldStop = () => deadline !== undefined && deadline - clock() < V247_TICK_STOP_MS
  return { cfg, forPhone, notifyOwner: async (t: string, phone: string) => { current = phone; await notifyOwner(t) }, setFormLeads: (l: FormLead[]) => { formLeadsBuf = l } }
}

// ---------- contexto de uma mensagem (só leituras) ----------

async function messageContext(db: StoreDb, phone: string, now: number) {
  const variants = whatsAppPhoneVariants(phone)
  const stored = whatsAppStoredPhoneVariants(phone)
  const since = new Date(now - 72 * HOUR).toISOString()

  const { data: leads } = await db.from('leads').select('form_name, created_at, name, archived')
    .in('phone_digits', variants).limit(50)
  // Lead ARQUIVADO não vale como critério de entrada (ex.: cadastro de teste). Arquivado de OUTRO funil continua
  // contando como "outro funil" abaixo: na dúvida, o agente fica quieto.
  const formLeads: FormLead[] = (leads || []).filter((l: LeadRow) => l.form_name === SITE_LEAD_FORM && l.created_at >= since && !l.archived)
    
    .map((l: LeadRow) => ({ whatsapp: phone, recebido: l.created_at, nome: l.name, empresa: '' }))
  let otherFunnel = (leads || []).some((l: LeadRow) => l.form_name !== SITE_LEAD_FORM)
  if (!otherFunnel) { // cliente cadastrado também é "outro funil"
    const { data: buyers } = await db.from('buyers').select('phone, whatsapp').eq('is_active', true)
    const p10 = digits(phone).slice(-10)
    otherFunnel = (buyers || []).some((b: BuyerRow) => p10.length === 10 && [b.phone, b.whatsapp].some(x => digits(x).slice(-10) === p10))
  }
  if (formLeads.length) otherFunnel = false // veio pelo formulário do Vendedor 24/7: é o nosso funil

  // Mensagens que o próprio agente enviou aparecem como "out" — não contam como o Leandro digitando.
  const { data: ours } = await db.from('vendedor247_outbox').select('text')
    .eq('phone_last4', last4(phone)).eq('sent', true).gte('at', new Date(now - 48 * HOUR).toISOString())
  const ourTexts = new Set<string>((ours || []).map((o: { text: string }) => o.text))
  const { data: outs } = await db.from('whatsapp_messages').select('body, sent_at')
    .eq('buyer_id', V247_OWNER_BUYER_ID).eq('direction', 'out').in('to_phone', stored)
    .gte('sent_at', new Date(now - 24 * HOUR).toISOString()).order('sent_at', { ascending: false }).limit(25)
  const human = (outs || []).find((m: OutRow) => !ourTexts.has(m.body))
  const lastOwnerMessageAt = human ? Date.parse(human.sent_at) : null

  const { count } = await db.from('whatsapp_messages').select('id', { count: 'exact', head: true })
    .eq('buyer_id', V247_OWNER_BUYER_ID).or(`from_phone.in.(${stored.join(',')}),to_phone.in.(${stored.join(',')})`)
  return { formLeads, otherFunnel, lastOwnerMessageAt, isFirst: (count ?? 1) === 0 }
}

const asConv = (c: Conv | undefined | null) => (c && c.phone ? c : null)

// ---------- entrada pelo webhook ----------

export type InboundEvent = { phone: string; text: string; type?: string; name?: string; now?: number; isGroup?: boolean; isBroadcast?: boolean }

/** Mensagem recebida: decide ANTES de guardar texto; elegível entra na fila. Devolve o que fez. */
export async function onInbound(db: StoreDb, ev: InboundEvent, over: Deps = {}) {
  const s = await loadSettings(db)
  if (!s.enabled) return { action: 'desligado' as const }
  const now = ev.now ?? over.now ?? Date.now()
  const phone = digits(ev.phone)
  const [conv] = await loadConvs(db, [phone])
  const ctx = await messageContext(db, phone, now)
  // Histórico mínimo (sem texto): número que já apareceu antes não tem mais "1ª mensagem", e a pausa de 24 h
  // do Leandro vale mesmo para quem nunca foi lead.
  const hist = await readHistory(db, phone)
  const isFirst = ctx.isFirst && !hist
  const real = asConv(conv)
  const pauseOnly = !real && hist?.paused_until ? { phone, paused_until: hist.paused_until } : null
  const store = createMemoryStore()
  const cfg = coreConfig(s)
  const d = decide({
    phone, isGroup: ev.isGroup, isBroadcast: ev.isBroadcast, conv: real ?? pauseOnly, isOtherFunnel: ctx.otherFunnel, firstInboundText: isFirst ? ev.text : null,
    formLeads: ctx.formLeads, lastOwnerMessageAt: ctx.lastOwnerMessageAt, now,
    denylist: cfg.denylist, formWindowH: cfg.formLeadsWindowH, pauseHours: cfg.pauseHours,
  })
  if (!d.respond) {
    store.ignored(phone, d.reason, now); await flush(db, store)
    // Desconhecido sem critério: guarda só "já apareceu" (sem texto) para a 1ª mensagem poder envelhecer.
    if (d.reason === 'sem_criterio_de_entrada' && !real && !hist) await writeHistory(db, phone, {}, now)
    return { action: 'ignorado' as const, reason: d.reason as string }
  }
  const { error } = await db.rpc('v247_push_pending', { p_phone: phone, p_lead: null, p_msg: { text: ev.text, type: ev.type || 'text', name: ev.name || '', t: now, first: isFirst } })
  if (error) throw new Error('v247_fila_falhou:' + (error.message || error.code))
  return { action: 'enfileirado' as const, eligible: d.eligible as string }
}

/** Mensagem que o dono enviou: #agente marca a conversa; digitação humana pausa 24 h. */
export async function onOwnerMessage(db: StoreDb, ev: { phone: string; text: string; now?: number; isGroup?: boolean; isBroadcast?: boolean }, over: Deps = {}) {
  const s = await loadSettings(db)
  if (!s.enabled) return { action: 'desligado' as const }
  if (ev.isGroup || ev.isBroadcast) return { action: 'ignorado' as const } // grupo/lista: nada é lido nem gravado
  const now = ev.now ?? over.now ?? Date.now()
  const phone = digits(ev.phone)
  const { data: ours } = await db.from('vendedor247_outbox').select('id')
    .eq('phone_last4', last4(phone)).eq('sent', true).eq('text', ev.text)
    .gte('at', new Date(now - 15 * 60e3).toISOString()).limit(1)
  if (ours?.length) return { action: 'eco_do_agente' as const } // foi o próprio agente, não o Leandro
  const convs = await loadConvs(db, [phone])
  const store = createMemoryStore(convs)
  const agent = build(db, s, store, over).forPhone(phone)
  let r: unknown
  if (/#agente\b/i.test(ev.text)) r = { action: 'marcado', ...agent.mark(phone, now) }
  else if (agent.ownerTyped(phone, now)) r = { action: 'pausado_24h' }
  else {
    // Número que ainda não é conversa do agente (família, amigo, lead futuro): o Leandro respondeu à mão, então a
    // pausa de 24 h vale igual. Guarda só um marcador pseudonimizado — NUNCA o texto que ele escreveu.
    await writeHistory(db, phone, { paused_until: now + coreConfig(s).pauseHours * HOUR }, now)
    r = { action: 'pausado_24h_sem_conversa' }
  }
  await flush(db, store)
  return r as { action: string }
}

// ---------- processamento (debounce / cron) ----------

/**
 * Responde à fila de UM telefone. Trava para nunca haver duas respostas ao mesmo tempo.
 * Prazo: `over.deadline` (ou agora + V247_TURN_BUDGET_MS). Turno que não cabe no prazo NÃO envia nada e devolve as
 * mensagens à fila (o cron do próximo minuto retoma): nada se perde e nada sai duplicado.
 */
export async function processPhone(db: StoreDb, phone: string, over: Deps = {}) {
  const s = await loadSettings(db)
  if (!s.enabled) return { action: 'desligado' }
  phone = digits(phone)
  const now = over.now ?? Date.now()
  const clock = over.clock ?? Date.now
  const deadline = over.deadline ?? clock() + V247_TURN_BUDGET_MS
  const iso = (t: number) => new Date(t).toISOString()
  if (deadline - clock() < V247_MIN_TURN_MS) return { action: 'adiado_por_tempo' } // fila intocada
  const { data: got } = await db.from('vendedor247_conversations')
    .update({ locked_until: iso(now + 120e3) }).eq('phone', phone)
    .or(`locked_until.is.null,locked_until.lt.${iso(now)}`).select('phone')
  if (!got?.length) return { action: 'ocupado' }
  const out: unknown[] = []
  try {
    for (let i = 0; i < 3; i++) {
      if (i > 0 && deadline - clock() < V247_MIN_TURN_MS) {
        // Sem tempo para outro turno: se ainda há fila, ela fica intacta para o próximo minuto.
        const { data: left } = await db.from('vendedor247_conversations').select('pending_since').eq('phone', phone).maybeSingle()
        if (left?.pending_since) out.push({ action: 'adiado_por_tempo' })
        break
      }
      const { data: taken, error } = await db.rpc('v247_take_pending', { p_phone: phone })
      if (error) throw new Error('v247_fila_falhou:' + (error.message || error.code))
      const msgs: Pending[] = taken || []
      if (!msgs.length) break
      const turnDeadline = Math.min(deadline, clock() + V247_TURN_BUDGET_MS)
      const ctx = await messageContext(db, phone, now)
      const store = createMemoryStore(await loadConvs(db, [phone]))
      const b = build(db, s, store, over, turnDeadline)
      b.setFormLeads(ctx.formLeads)
      const agent = b.forPhone(phone)
      try {
        out.push(await agent.handleInbound({
          phone, name: msgs[0].name, text: msgs.map(m => m.text).join('\n'), type: msgs[0].type,
          isOtherFunnel: ctx.otherFunnel, firstInboundText: msgs[0].first ? msgs[0].text : null, // "1ª mensagem" foi medida na entrada, antes de gravar
          lastOwnerMessageAt: ctx.lastOwnerMessageAt, now,
        }))
      } catch (e) {
        if (isTimeBudget(e)) {
          // Não coube no prazo: nada foi enviado (o modelo é chamado antes de qualquer envio). Devolve as mensagens à fila.
          store._clear() // descarta eventos/alterações deste turno incompleto
          try {
            for (const m of msgs) {
              const { error: pe } = await db.rpc('v247_push_pending', { p_phone: phone, p_lead: null, p_msg: m })
              if (pe) throw new Error(pe.message || pe.code)
            }
            await db.from('vendedor247_events').insert([{ phone_last4: last4(phone), type: 'turno_adiado_por_tempo', data: { msgs: msgs.length } }])
            out.push({ action: 'adiado_por_tempo' })
          } catch (pe) {
            // Sem como devolver à fila: não some em silêncio.
            out.push({ action: 'erro', erro: 'requeue_falhou' })
            await b.notifyOwner(`⚠️ O agente estourou o tempo e não conseguiu guardar a mensagem do contato ...${last4(phone)} (${((pe as Error)?.message || 'erro').slice(0, 60)}). Veja a conversa e responda você: https://wa.me/${phone}`, phone).catch(() => {})
          }
          break
        }
        // Envio/IA falhou no meio: não some em silêncio — registra e avisa o Leandro (quem responde é ele).
        const msg = (e as Error)?.message || 'erro'
        store.event('erro_processamento', { phone, erro: msg.slice(0, 80) })
        out.push({ action: 'erro', erro: msg.slice(0, 80) })
        await b.notifyOwner(`⚠️ O agente não conseguiu responder o contato ...${last4(phone)} (${msg.slice(0, 60)}). Veja a conversa e responda você: https://wa.me/${phone}`, phone).catch(() => {})
        break
      } finally { await flush(db, store) } // grava o que o agente já fez, mesmo se um envio falhar
    }
  } finally {
    await db.from('vendedor247_conversations').update({ locked_until: null }).eq('phone', phone)
  }
  return { action: 'processado', results: out }
}

/**
 * Cron de 1 min: fila esquecida (função morreu no debounce) + follow-ups/lembretes.
 * Orçamento total V247_RUN_BUDGET_MS: telefones são atendidos do mais antigo para o mais novo e só enquanto couber
 * um turno inteiro; o que não coube fica na fila para o próximo minuto. Follow-ups/lembretes ficam com uma reserva.
 */
export async function runCron(db: StoreDb, over: Deps = {}) {
  const s = await loadSettings(db)
  if (!s.enabled) return { action: 'desligado' }
  const now = over.now ?? Date.now()
  const clock = over.clock ?? Date.now
  const runEnd = clock() + (over.budgetMs ?? V247_RUN_BUDGET_MS)
  const queueEnd = runEnd - V247_TICK_RESERVE_MS
  const { data: waiting } = await db.from('vendedor247_conversations').select('phone')
    .not('pending_since', 'is', null).lt('pending_since', new Date(now - 8000).toISOString()).order('pending_since', { ascending: true }).limit(20)
  const processed: unknown[] = []
  let adiados = 0
  for (const r of waiting || []) {
    if (queueEnd - clock() < V247_MIN_TURN_MS) { adiados++; continue } // fica na fila (não foi tocado)
    const res = await processPhone(db, r.phone, { ...over, deadline: Math.min(queueEnd, clock() + V247_TURN_BUDGET_MS) })
    const results = (res as { results?: { action: string }[] }).results || []
    if (res.action === 'adiado_por_tempo' || results.some(x => x.action === 'adiado_por_tempo')) adiados++
    processed.push({ phone: last4(r.phone), ...res })
  }
  const store = createMemoryStore(await loadConvs(db))
  const b = build(db, s, store, over, runEnd)
  let ticks: { phone: string; action: string }[] = []
  try { ticks = await b.forPhone('').tick(now) } finally { await flush(db, store) }
  return { action: 'ok', fila: processed.length, adiados, tick: ticks.map(t => ({ ...t, phone: last4(t.phone) })) }
}
