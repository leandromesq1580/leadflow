// @ts-nocheck — conversas do agente (núcleo JS) com armazém em memória; roda via tsx.
"use strict"
const test = require("node:test")
const assert = require("node:assert")
const fs = require("fs"), os = require("os"), path = require("path")
const { createAgent, unofferedTime } = require("../src/lib/vendedor247/core/agent")
const { createMemoryStore } = require("../src/lib/vendedor247/store")
const { parseSettings, coreConfig } = require("../src/lib/vendedor247/config")
const { fakeCalendar, zonedToUtc } = require("../src/lib/vendedor247/core/calendar")

const cfg = coreConfig(parseSettings({}), {})
const T0 = zonedToUtc(2026, 12, 8, 11, 0)
function mk(llmQueue = [], over = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "v247t-"))
  const store = createMemoryStore(), sent = [], notes = []
  const q = [...llmQueue]
  const llm = { async complete() { const f = q.shift(); if (!f) throw new Error("sem_roteiro"); return f() } }
  const agent = createAgent({ cfg: { ...cfg, ...(over.cfg || {}) }, store, llm, cal: over.cal || fakeCalendar([]), simulated: true, formLeads: () => over.form || [],
    send: async (p, t) => sent.push(t), notifyOwner: async t => notes.push(t) })
  return { agent, store, sent, notes, dir }
}
const inbound = (o = {}) => ({ phone: "15551230001", text: "Vendedor 24/7", isOtherFunnel: false, firstInboundText: "Vendedor 24/7", now: T0, ...o })
const say = c => () => ({ content: c, toolCalls: [] })

test("ignorado: nada de texto e nenhum arquivo de conversa; log com telefone mascarado", async () => {
  const { agent, store, dir, sent } = mk()
  const r = await agent.handleInbound(inbound({ isOtherFunnel: true, text: "segredo de familia 123" }))
  assert.equal(r.action, "ignorado"); assert.equal(sent.length, 0); assert.equal(store.getConv("15551230001"), null)
  const log = JSON.stringify(store._events())
  assert.ok(!log.includes("segredo")); assert.ok(!log.includes("15551230001")); assert.ok(log.includes("0001"))
})
test("falha da IA: passa ao Leandro, nao responde ao lead", async () => {
  const { agent, notes, sent } = mk([])
  const r = await agent.handleInbound(inbound())
  assert.equal(r.motivo, "ia_indisponivel"); assert.equal(sent.length, 0); assert.match(notes[0], /ia_indisponivel/)
})
test("primeira resposta sem 'IA' e barrada; 2 barradas seguidas passam ao Leandro", async () => {
  const { agent, notes, sent } = mk([say("Oi! Aqui é a assistente do Leandro."), say("Olá, sou a assistente do Leandro.")])
  const r = await agent.handleInbound(inbound())
  assert.equal(r.motivo, "resposta_bloqueada"); assert.match(notes[0], /resposta_da_ia_bloqueada/)
  assert.ok(!sent.some(t => /assistente do Leandro\.$/.test(t) && !/IA/.test(t) && t.startsWith("Oi!")))
})
test("Leandro digitou: pausa 24h; depois volta; #agente limpa a pausa", async () => {
  const { agent } = mk([say("Oi! Sou a assistente de IA do Leandro. Qual o seu negócio?"), say("Certo! Em que cidade?")])
  await agent.handleInbound(inbound())
  assert.equal(agent.ownerTyped("15551230001", T0 + 60e3), true)
  assert.equal((await agent.handleInbound(inbound({ text: "ola", now: T0 + 3600e3 }))).reason, "pausado_leandro_digitou")
  assert.equal(agent.mark("15551230001", T0 + 7200e3).ok, true)
  const r = await agent.handleInbound(inbound({ text: "ola", now: T0 + 7300e3 })); assert.equal(r.action, "respondeu")
})
test("#agente em contato salvo: responde; 'parou' nao reabre", async () => {
  const a = mk([say("Oi! Sou a assistente de IA do Leandro. Qual o seu negócio?")])
  a.agent.mark("15557770000")
  const r = await a.agent.handleInbound(inbound({ phone: "15557770000", isOtherFunnel: true, firstInboundText: null, text: "oi", lastOwnerMessageAt: T0 - 60e3 }))
  assert.equal(r.action, "respondeu")
  const b = mk([say("Oi! Sou a assistente de IA do Leandro.")])
  await b.agent.handleInbound(inbound()); await b.agent.handleInbound(inbound({ text: "parar", now: T0 + 1e3 }))
  assert.equal(b.agent.mark("15551230001").ok, false)
})
test("limite por hora: passa ao Leandro sem mandar mais nada", async () => {
  const { agent, sent, notes } = mk(Array(20).fill(0).map(() => say("Ótimo! Em que cidade fica?")), { cfg: { maxAgentMsgsPerHour: 3 } })
  await agent.handleInbound(inbound({ text: "Vendedor 24/7", firstInboundText: "x Vendedor 24/7" })) // 1a precisa de IA no texto -> barrada
  const { agent: a2, sent: s2, notes: n2 } = mk([say("Oi! Sou a assistente de IA. E você?"), ...Array(8).fill(0).map(() => say("Entendi. Mais algum detalhe?"))], { cfg: { maxAgentMsgsPerHour: 3 } })
  for (let i = 0; i < 6; i++) await a2.handleInbound(inbound({ text: "mensagem " + i, now: T0 + i * 1000 }))
  assert.ok(s2.length <= 3); assert.match(n2[0], /limite_de_mensagens_por_hora/)
})
test("lembretes 24h e 1h antes; nao repete", async () => {
  const cal = fakeCalendar([])
  const slotQ = [() => ({ content: "", toolCalls: [{ id: "1", name: "get_slots", args: {} }] }), null]
  const { agent, sent, store } = mk([slotQ[0], () => ({ content: "Opções (ET):\nQua 09/12, 15h30 ET\nQual prefere? Sou IA.", toolCalls: [] })], { cal })
  // oferta (resposta valida pois cita so o horario oferecido)
  await agent.handleInbound(inbound({ firstInboundText: "Vendedor 24/7" }))
  const conv = store.getConv("15551230001"); assert.ok(conv.offered_slots.length >= 2)
  // fecha agendamento diretamente pelo estado (reuso da ferramenta ja testada na simulacao)
  conv.status = "agendado"; conv.booking = { start: T0 + 30 * 3600e3, end: T0 + 31 * 3600e3, meetLink: "https://meet.example.invalid/x" }; store.saveConv(conv)
  const n0 = sent.length
  const r1 = await agent.tick(T0 + 7 * 3600e3 + 60e3) // faltam 23h
  assert.deepEqual(r1.map(x => x.action), ["lembrete_d24"])
  assert.deepEqual(await agent.tick(T0 + 8 * 3600e3), [])
  const r2 = await agent.tick(T0 + 29 * 3600e3 + 60e3) // falta ~1h
  assert.deepEqual(r2.map(x => x.action), ["lembrete_h1"]); assert.equal(sent.length, n0 + 2)
})
test("follow-up nao sai de madrugada (ET)", async () => {
  const { agent, sent } = mk([say("Olá! Sou a assistente de IA do Leandro. Qual o seu negócio?")])
  await agent.handleInbound(inbound({ now: zonedToUtc(2026, 12, 8, 18, 30) }))
  const n = sent.length
  assert.deepEqual(await agent.tick(zonedToUtc(2026, 12, 8, 22, 0)), []) // 22h ET: calado
  assert.equal(sent.length, n)
  assert.equal((await agent.tick(zonedToUtc(2026, 12, 9, 9, 30))).length, 1)
})
test("horario citado fora dos oferecidos e detectado", () => {
  const slots = [{ start: zonedToUtc(2026, 12, 9, 15, 30) }]
  assert.equal(unofferedTime("Tenho Qua 09/12, 15h30 ET", slots), false)
  assert.equal(unofferedTime("Que tal amanhã às 16h?", slots), true)
  assert.equal(unofferedTime("Que tal às 16h?", []), true)
  assert.equal(unofferedTime("Quantos leads por mês?", []), false)
})
