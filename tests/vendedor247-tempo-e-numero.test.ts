// Revisao do GURU (t_981b6e0a): trava de numero, orcamento de tempo, pos-agendamento e "tu" em espanhol.
// Sem rede, sem Google, sem WhatsApp: banco, modelo, agenda e relogio sao falsos; roda via tsx.
import test from 'node:test'
import assert from 'node:assert/strict'
import { onInbound, processPhone, runCron, V247_RUN_BUDGET_MS, V247_TURN_BUDGET_MS } from '../src/lib/vendedor247/runtime'
import * as llmMod from '../src/lib/vendedor247/core/llm'
import * as policyMod from '../src/lib/vendedor247/core/policy'
import * as agentMod from '../src/lib/vendedor247/core/agent'
import * as storeMod from '../src/lib/vendedor247/store'
import * as configMod from '../src/lib/vendedor247/config'
import * as calendarMod from '../src/lib/vendedor247/core/calendar'
import { SITE_LEAD_FORM } from '../src/lib/site-lead-intake'

type Loose = ReturnType<typeof JSON.parse> // JSON/objetos de teste sem esquema
const loose = (x: unknown): Loose => x // nucleo e JS sem tipos: so o teste o enxerga assim
const { openaiLLM, TimeBudgetError } = loose(llmMod)
const { validateOutgoing } = loose(policyMod)
const { createAgent } = loose(agentMod)
const { createMemoryStore } = loose(storeMod)
const { parseSettings, coreConfig } = loose(configMod)
const { fakeCalendar, zonedToUtc } = loose(calendarMod)

// ---------- trava de numero (nos dois sentidos) ----------
const opts = (leadText: string, extra: Loose = {}) => ({ expectedLang: 'pt', leadText, ...extra })
test('trava: numero que o PROPRIO lead escreveu pode ser repetido', () => {
  const v = validateOutgoing('Entendi: uns 35 leads por mês e poucos respondem. O que mais te trava hoje?', opts('hoje recebo uns 35 leads por mês'))
  assert.equal(v.ok, true, JSON.stringify(v.problems))
  assert.equal(validateOutgoing('Com 1.200 clientes na base, faz sentido automatizar o primeiro contato.', opts('tenho 1200 clientes na base')).ok, true)
})
test('trava: numero que o lead NAO disse continua barrado (resultado/garantia inventados)', () => {
  for (const t of ['Já trouxemos 500 leads para clientes como você.', 'Você vai receber 100 clientes no primeiro mês.', 'Geramos 80 leads por semana.']) {
    const v = validateOutgoing(t, opts('hoje recebo uns 35 leads por mês'))
    assert.equal(v.ok, false, t); assert.ok(v.problems.includes('numero_de_resultado_nao_autorizado'), t)
  }
})
test('trava: o lead disse 35, o agente promete 35 como resultado nosso -> barrado; 165 autorizado segue passando', () => {
  const lead = 'hoje recebo uns 35 leads por mês'
  assert.equal(validateOutgoing('Nós trouxemos 35 leads para um cliente parecido com você.', opts(lead)).ok, false)
  assert.equal(validateOutgoing('Já geramos 35 leads por mês para clientes.', opts(lead)).ok, false)
  assert.equal(validateOutgoing('Na prova da demo, o robô atendeu 165 leads reais.', opts(lead)).ok, true)
  assert.equal(validateOutgoing('Atendemos 35 leads por mês?', opts('')).ok, false) // sem fala do lead com esse numero
})
test('trava: o numero tem que ser do LEAD, nao do que o agente escreveu antes', () => {
  assert.equal(validateOutgoing('Uns 40 leads por mês, certo?', opts('quero saber como funciona')).ok, false)
})

// ---------- espanhol: sempre "tu" ----------
test('espanhol: tratamento de "usted" e barrado; "tu" passa; textos padrao ja saem em "tu"', () => {
  const es = (t: string) => validateOutgoing(t, { expectedLang: 'es', leadText: '' })
  assert.ok(es('Hola, soy la asistente de IA de Leandro. ¿Usted tiene negocio?').problems.includes('trato_usted'))
  assert.equal(es('Hola, soy la asistente de IA de Leandro. ¿Qué negocio tienes?').ok, true)
  const { T } = loose(policyMod)
  const blob = JSON.stringify(Object.values(T).map(o => (o as Loose).es).filter(Boolean))
  assert.ok(!/\b(usted|ustedes|su tiempo|le responde|le interesa|le paso|quiere ver|puede escribirme)\b/i.test(blob), blob)
})

// ---------- LLM: prazo ----------
const res = (status: number, body: Loose) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body })
const chatOk = (content: string) => res(200, { choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
const KEY = 'chave-de-teste'
test('prazo: sem tempo restante o modelo nem e chamado (TimeBudgetError, zero HTTP)', async () => {
  let calls = 0
  const llm = openaiLLM({ model: 'gpt-6-luna', key: KEY }, { fetchImpl: async () => { calls++; return chatOk('oi') }, clock: () => 1000 })
  await assert.rejects(llm.complete({ system: 'S', messages: [], deadline: 1000 + 2999 }), (e: Loose) => e.code === 'V247_TIME_BUDGET' && e instanceof TimeBudgetError)
  assert.equal(calls, 0)
})
test('prazo: o retry nao dorme alem do prazo (uma chamada, sem espera)', async () => {
  let calls = 0; const waits: number[] = []
  const llm = openaiLLM({ model: 'gpt-6-luna', key: KEY }, { fetchImpl: async () => { calls++; return res(503, {}) }, sleep: async (ms: number) => { waits.push(ms) }, clock: () => 0 })
  await assert.rejects(llm.complete({ system: 'S', messages: [], deadline: 3500 }), (e: Loose) => e.code === 'V247_TIME_BUDGET')
  assert.equal(calls, 1); assert.deepEqual(waits, [])
})
test('prazo: com tempo de sobra, o comportamento anterior e o mesmo (retry com espera)', async () => {
  let calls = 0; const waits: number[] = []
  const llm = openaiLLM({ model: 'gpt-6-luna', key: KEY }, { fetchImpl: async () => (++calls === 1 ? res(503, {}) : chatOk('ok')), sleep: async (ms: number) => { waits.push(ms) }, clock: () => 0 })
  assert.equal((await llm.complete({ system: 'S', messages: [], deadline: 60_000 })).content, 'ok'); assert.deepEqual(waits, [800])
})

// ---------- banco falso (so o que o agente usa) ----------
function splitTop(s: string) { const out: string[] = []; let d = 0, cur = ''; for (const ch of s) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && d === 0) { out.push(cur); cur = '' } else cur += ch } out.push(cur); return out }
function cond(row: Loose, c: string) {
  const m = c.match(/^([a-z_]+)\.(is|lt|in)\.(.*)$/); if (!m) return false
  const [, col, op, val] = m
  if (op === 'is') return row[col] === null || row[col] === undefined
  if (op === 'lt') return row[col] !== null && row[col] !== undefined && row[col] < val
  return val.slice(1, -1).split(',').includes(String(row[col]))
}
function fakeDb(seed: Record<string, Loose[]> = {}) {
  const tables: Record<string, Loose[]> = { settings: [], leads: [], buyers: [], whatsapp_messages: [], vendedor247_conversations: [], vendedor247_events: [], vendedor247_outbox: [], ...seed }
  let seq = 1
  const from = (name: string) => {
    tables[name] ??= []
    const st: Loose = { f: [], op: 'select', payload: null, opts: {}, ord: null, lim: null, single: false, ret: false }
    const run = () => {
      const rows = tables[name]
      const match = (r: Loose) => st.f.every((fn: (r: Loose) => boolean) => fn(r))
      if (st.op === 'insert') { for (const r of ([] as Loose[]).concat(st.payload)) rows.push({ id: seq++, at: new Date().toISOString(), ...r }); return { data: null, error: null } }
      if (st.op === 'upsert') { for (const r of ([] as Loose[]).concat(st.payload)) { const i = rows.findIndex(x => x.phone === r.phone); if (i >= 0) rows[i] = { ...rows[i], ...r }; else rows.push({ pending: [], pending_since: null, locked_until: null, ...r }) } return { data: null, error: null } }
      if (st.op === 'update') { const hit = rows.filter(match); hit.forEach(r => Object.assign(r, st.payload)); return { data: st.ret ? hit.map(r => ({ ...r })) : null, error: null } }
      let out = rows.filter(match)
      if (st.ord) out = [...out].sort((a, b) => (a[st.ord.c] < b[st.ord.c] ? 1 : -1) * (st.ord.asc ? -1 : 1))
      if (st.lim) out = out.slice(0, st.lim)
      if (st.opts.head) return { data: null, count: out.length, error: null }
      return { data: st.single ? (out[0] ?? null) : out.map(r => ({ ...r })), count: out.length, error: null }
    }
    const q: Loose = {
      select(_c?: string, o: Loose = {}) { if (st.op === 'update') st.ret = true; st.opts = o; return q },
      insert(p: Loose) { st.op = 'insert'; st.payload = p; return q },
      update(p: Loose) { st.op = 'update'; st.payload = p; return q },
      upsert(p: Loose) { st.op = 'upsert'; st.payload = p; return q },
      eq(c: string, v: unknown) { st.f.push((r: Loose) => r[c] === v); return q },
      in(c: string, v: unknown[]) { st.f.push((r: Loose) => v.map(String).includes(String(r[c]))); return q },
      gte(c: string, v: string) { st.f.push((r: Loose) => r[c] >= v); return q },
      lt(c: string, v: string) { st.f.push((r: Loose) => r[c] !== null && r[c] !== undefined && r[c] < v); return q },
      not(c: string) { st.f.push((r: Loose) => r[c] !== null && r[c] !== undefined); return q },
      or(s: string) { const cs = splitTop(s); st.f.push((r: Loose) => cs.some(c => cond(r, c))); return q },
      order(c: string, o: Loose) { st.ord = { c, asc: o?.ascending !== false }; return q },
      limit(n: number) { st.lim = n; return q },
      maybeSingle() { st.single = true; return q },
      then(res: (v: Loose) => unknown, rej: (e: unknown) => unknown) { try { return Promise.resolve(run()).then(res, rej) } catch (e) { return Promise.reject(e).then(res, rej) } },
    }
    return q
  }
  const rpc = async (fn: string, a: Loose) => {
    const rows = tables.vendedor247_conversations
    if (fn === 'v247_push_pending') {
      let r = rows.find(x => x.phone === a.p_phone)
      if (!r) { r = { phone: a.p_phone, status: 'ativo', data: {}, pending: [], pending_since: null, locked_until: null }; rows.push(r) }
      r.pending = [...r.pending, a.p_msg]; r.pending_since = r.pending_since || new Date().toISOString()
      return { data: null, error: null }
    }
    if (fn === 'v247_take_pending') {
      const r = rows.find(x => x.phone === a.p_phone); const p = r ? r.pending : []
      if (r) { r.pending = []; r.pending_since = null }
      return { data: p, error: null }
    }
    return { data: null, error: { message: 'rpc?' } }
  }
  return { from, rpc, tables }
}
const phones = ['15551230001', '15551230002', '15551230003', '15551230004', '15551230005']
const setting = { key: 'vendedor247', value: { enabled: true } }
const formLead = (phone: string) => ({ id: 'L' + phone, form_name: SITE_LEAD_FORM, name: 'João', phone_digits: phone, created_at: new Date(Date.now() - 3600e3).toISOString() })
const OK_TEXT = 'Olá João! Sou o assistente de IA do Leandro. Vi seu cadastro do Vendedor 24/7 e posso te mostrar a demonstração em 30 minutos. Você prefere de manhã ou à tarde?'
// Modo teste (padrao): nada sai de verdade; o que o agente "enviou" fica no outbox (kind 'lead'). Contamos por la.
const spy = (db: ReturnType<typeof fakeDb>) => ({ get sent() { return db.tables.vendedor247_outbox.filter(o => o.kind === 'lead').map(o => ({ p: o.phone_last4 as string, t: o.text as string })) }, send: async () => true })
async function seedQueue(db: ReturnType<typeof fakeDb>, list: string[]) {
  for (const [i, ph] of list.entries()) {
    await onInbound(db as never, { phone: ph, text: 'oi ' + ph.slice(-1) })
    const c = db.tables.vendedor247_conversations.find(x => x.phone === ph)!
    c.pending_since = new Date(Date.now() - (120 - i) * 1000).toISOString() // o 1o e o mais antigo
  }
}
const timeoutLlm = { async complete() { throw new TimeBudgetError('teste') } }
const sayLlm = (text: string) => ({ async complete() { return { content: text, toolCalls: [] } } })

// ---------- tempo: turno ----------
test('tempo: turno que estoura o prazo NAO envia nada e devolve a mensagem para a fila; o proximo minuto responde UMA vez', async () => {
  const db = fakeDb({ settings: [setting], leads: [formLead(phones[0])] })
  await onInbound(db as never, { phone: phones[0], text: 'quero a demo' })
  const s = spy(db)
  const r1 = await processPhone(db as never, phones[0], { llm: timeoutLlm, send: s.send })
  assert.deepEqual((r1 as Loose).results, [{ action: 'adiado_por_tempo' }])
  assert.equal(s.sent.length, 0, 'nada enviado')
  const conv = db.tables.vendedor247_conversations[0]
  assert.equal(conv.pending.length, 1, 'mensagem de volta na fila'); assert.equal(conv.pending[0].text, 'quero a demo')
  assert.equal(conv.locked_until, null, 'trava liberada')
  assert.equal(db.tables.vendedor247_outbox.length, 0)
  assert.ok(db.tables.vendedor247_events.some(e => e.type === 'turno_adiado_por_tempo'))
  assert.ok(!JSON.stringify(conv.data ?? {}).includes('quero a demo'), 'turno incompleto nao deixou a fala gravada no historico')
  // proximo minuto
  const r2 = await processPhone(db as never, phones[0], { llm: sayLlm(OK_TEXT), send: s.send })
  assert.equal((r2 as Loose).action, 'processado'); assert.equal(s.sent.length, 1)
  assert.equal(db.tables.vendedor247_conversations[0].pending.length, 0)
  assert.equal((await processPhone(db as never, phones[0], { llm: sayLlm(OK_TEXT), send: s.send }) as Loose).results.length, 0, 'sem fila, sem resposta duplicada')
  assert.equal(s.sent.length, 1)
})
test('tempo: prazo curto demais -> nem comeca; fila e travas intactas', async () => {
  const db = fakeDb({ settings: [setting], leads: [formLead(phones[0])] })
  await onInbound(db as never, { phone: phones[0], text: 'oi' })
  const s = spy(db); const t = 0
  const r = await processPhone(db as never, phones[0], { llm: sayLlm(OK_TEXT), send: s.send, clock: () => t, deadline: t + 5000 })
  assert.equal(r.action, 'adiado_por_tempo'); assert.equal(s.sent.length, 0)
  assert.equal(db.tables.vendedor247_conversations[0].pending.length, 1); assert.equal(db.tables.vendedor247_conversations[0].locked_until ?? null, null)
})
test('tempo: o orcamento padrao cabe em maxDuration=120 s com folga', () => {
  assert.ok(V247_RUN_BUDGET_MS <= 100_000, String(V247_RUN_BUDGET_MS)); assert.ok(V247_TURN_BUDGET_MS < V247_RUN_BUDGET_MS)
})

// ---------- tempo: cron ----------
test('cron: 5 na fila, cada turno "gasta" 25 s do relogio -> so cabem 3 no orcamento; o resto sai no minuto seguinte, uma vez cada, em ordem', async () => {
  const db = fakeDb({ settings: [setting], leads: phones.map(formLead) })
  await seedQueue(db, phones)
  let t = 1_000_000; const clock = () => t
  const s = spy(db)
  const llm = { async complete() { t += 25_000; return { content: OK_TEXT, toolCalls: [] } } }
  const r1 = (await runCron(db as never, { llm, send: s.send, clock })) as Loose
  assert.equal(r1.fila, 3, JSON.stringify(r1)); assert.equal(r1.adiados, 2)
  assert.deepEqual(s.sent.map(x => x.p), phones.slice(0, 3).map(p => p.slice(-4)), 'mais antigos primeiro')
  for (const ph of phones.slice(3)) assert.equal(db.tables.vendedor247_conversations.find(x => x.phone === ph)!.pending.length, 1, 'nao tocados: continuam na fila')
  // minuto seguinte (relogio novo)
  t += 60_000
  const r2 = (await runCron(db as never, { llm, send: s.send, clock })) as Loose
  assert.equal(r2.fila, 2); assert.equal(r2.adiados, 0)
  assert.deepEqual(s.sent.map(x => x.p), phones.map(p => p.slice(-4)), 'cada telefone respondido exatamente uma vez, nenhum perdido')
  assert.ok(db.tables.vendedor247_conversations.every(c => c.pending.length === 0))
  assert.equal((await runCron(db as never, { llm, send: s.send, clock }) as Loose).fila, 0)
  assert.equal(s.sent.length, 5)
})
test('cron: um turno que estoura no meio nao derruba os outros nem perde a mensagem', async () => {
  const db = fakeDb({ settings: [setting], leads: phones.slice(0, 2).map(formLead) })
  await seedQueue(db, phones.slice(0, 2))
  const s = spy(db); let n = 0
  const llm = { async complete() { if (++n === 1) throw new TimeBudgetError('teste'); return { content: OK_TEXT, toolCalls: [] } } }
  const r = (await runCron(db as never, { llm, send: s.send })) as Loose
  assert.equal(r.fila, 2); assert.equal(r.adiados, 1)
  assert.deepEqual(s.sent.map(x => x.p), [phones[1].slice(-4)])
  assert.equal(db.tables.vendedor247_conversations.find(x => x.phone === phones[0])!.pending.length, 1, 'a que estourou voltou para a fila')
})

// ---------- agente: follow-up respeita o prazo ----------
const cfg = coreConfig(parseSettings({}), {})
const T0 = zonedToUtc(2026, 12, 8, 11, 0)
function mkAgent(over: Loose = {}) {
  const store = createMemoryStore(); const sent: string[] = []; const notes: string[] = []
  const agent = createAgent({ cfg, store, llm: over.llm ?? { async complete() { throw new Error('sem_roteiro') } }, cal: fakeCalendar([]), simulated: true, formLeads: () => [],
    send: async (_p: string, t: string) => sent.push(t), notifyOwner: async (t: string) => notes.push(t), ...over.deps })
  return { agent, store, sent, notes }
}
test('tick: sem tempo, nao envia follow-up; fica devido para o proximo minuto (e nao duplica depois)', async () => {
  let stop = true
  const { agent, store, sent } = mkAgent({ deps: { shouldStop: () => stop } })
  store.saveConv({ phone: '15551230001', status: 'ativo', lang: 'pt', messages: [{ role: 'lead', text: 'oi', t: T0 }, { role: 'agent', text: 'Olá!', t: T0 }], followups_sent: 0, eligible_reason: 'formulario_72h', notes: {}, offered_slots: [] })
  const later = T0 + 3 * 3600e3
  assert.deepEqual((await agent.tick(later)).map((x: Loose) => x.action), ['adiado_por_tempo']); assert.equal(sent.length, 0)
  stop = false
  assert.deepEqual((await agent.tick(later + 60e3)).map((x: Loose) => x.action), ['followup_1']); assert.equal(sent.length, 1)
  assert.deepEqual(await agent.tick(later + 120e3), []); assert.equal(sent.length, 1)
})

// ---------- pos-agendamento ----------
function booked(llmReplies: string[] = []) {
  const q = [...llmReplies]; let calls = 0
  const llm = { async complete() { calls++; return { content: q.shift() ?? 'Combinado.', toolCalls: [] } } }
  const m = mkAgent({ llm })
  m.store.saveConv({ phone: '15551230001', status: 'agendado', lang: 'pt', name: 'Maria', messages: [{ role: 'lead', text: 'oi', t: T0 }, { role: 'agent', text: 'Agendado!', t: T0 }],
    booking: { start: T0 + 30 * 3600e3, end: T0 + 31 * 3600e3, meetLink: 'https://meet.example.invalid/x' }, eligible_reason: 'formulario_72h', booking_notified: true, notes: {}, offered_slots: [] })
  return { ...m, calls: () => calls }
}
const inb = (text: string, dt = 60e3) => ({ phone: '15551230001', text, isOtherFunnel: false, firstInboundText: null, now: T0 + dt })
test('pos-agendamento: so o e-mail -> agradece e encerra, avisa o e-mail ao Leandro, SEM handoff e SEM chamar o modelo', async () => {
  const m = booked()
  const r = await m.agent.handleInbound(inb('maria@exemplo.com'))
  assert.equal(r.action, 'resposta_padrao'); assert.equal(m.calls(), 0)
  assert.equal(m.sent.length, 1); assert.match(m.sent[0], /Combinado|Até a demo/)
  assert.equal(m.notes.length, 1); assert.match(m.notes[0], /maria@exemplo\.com/); assert.doesNotMatch(m.notes[0], /passou|handoff|assuma/i)
  assert.equal(m.store.getConv('15551230001').status, 'agendado'); assert.ok(!m.store.getConv('15551230001').pending_handoff)
  assert.equal((await m.agent.handleInbound(inb('obrigada', 120e3))).action, 'resposta_padrao'); assert.equal(m.sent.length, 1, 'agradecimento so uma vez')
})
test('pos-agendamento: pedido de remarcar/pergunta NAO e engolido: vai ao modelo', async () => {
  for (const t of ['preciso remarcar para sexta', 'posso mudar o horário?', 'maria@exemplo.com e quero cancelar', 'qual o link da reunião?']) {
    const m = booked(['Vou avisar o Leandro para ajustar com você.'])
    await m.agent.handleInbound(inb(t)); assert.equal(m.calls(), 1, t)
  }
})
test('pos-agendamento: e-mail + agradecimento em espanhol responde em espanhol, com "tu"', async () => {
  const m = booked(); m.store.getConv('15551230001').lang = 'es'
  await m.agent.handleInbound(inb('gracias, mi correo es ana@ejemplo.com'))
  assert.equal(m.calls(), 0); assert.match(m.sent[0], /avísame/)
})
