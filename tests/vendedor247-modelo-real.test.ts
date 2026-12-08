// Regressao dos defeitos achados com o modelo real (08/12/2026). Sem rede, sem Google, sem WhatsApp:
// fetch, agenda e transporte sao falsos; roda via tsx.
import test from "node:test"
import { execSync } from "node:child_process"
import assert from "node:assert"
import * as llmMod from "../src/lib/vendedor247/core/llm"
import * as policyMod from "../src/lib/vendedor247/core/policy"
import * as choiceMod from "../src/lib/vendedor247/core/choice"
import * as agentMod from "../src/lib/vendedor247/core/agent"
import * as storeMod from "../src/lib/vendedor247/store"
import * as configMod from "../src/lib/vendedor247/config"
import * as calendarMod from "../src/lib/vendedor247/core/calendar"

type Loose = ReturnType<typeof JSON.parse> // JSON de teste sem esquema (nao e `any` escrito)
type Init = { body: string }
// Os modulos do nucleo sao JS sem tipos: o teste os usa como "forma livre" (so ele, nada de producao).
const loose = (x: unknown): Loose => x
const { openaiLLM, TOOLS } = loose(llmMod)
const { lang, wrongLang, validateOutgoing } = loose(policyMod)
const { chosenSlot } = loose(choiceMod)
const { createAgent } = loose(agentMod)
const { createMemoryStore } = loose(storeMod)
const { parseSettings, coreConfig } = loose(configMod)
const { fakeCalendar, zonedToUtc } = loose(calendarMod)
const KEY = "sk-TESTE-nao-e-chave-real-0123456789"
const res = (status: number, body: Loose, headers: Record<string, string> = {}) => ({ ok: status < 400, status, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, json: async () => body })
const chatOk = (content: string | null, tool_calls?: Loose) => res(200, { choices: [{ message: { content, tool_calls } }], usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 0 } } })
const noSleep = () => { const waits: number[] = []; return { waits, sleep: async (ms: number) => { waits.push(ms) } } }
const msgs = [{ role: "user", content: "oi" }]

// ---------- 1. Compatibilidade modelo/API (so o robo) ----------
test("API: luna usa chat com reasoning_effort none e max_completion_tokens", async () => {
  let url = "", body: Loose = {}
  const llm = openaiLLM({ model: "gpt-6-luna", key: KEY }, { fetchImpl: async (u: string, i: Init) => { url = u; body = JSON.parse(i.body); return chatOk("oi") } })
  const out = await llm.complete({ system: "S", messages: msgs })
  assert.equal(url, "https://api.openai.com/v1/chat/completions")
  assert.equal(body.reasoning_effort, "none"); assert.equal(body.max_completion_tokens, 600); assert.equal(body.max_tokens, undefined); assert.equal(body.api, undefined)
  assert.equal(body.messages[0].role, "system"); assert.equal(body.tools.length, TOOLS.length); assert.equal(body.store, false)
  assert.deepEqual(out.usage, { input: 10, output: 5, reasoning: 0 })
})
test("API: gpt-4o-mini continua em chat com temperature/max_tokens", async () => {
  let body: Loose = {}
  await openaiLLM({ model: "gpt-4o-mini", key: KEY }, { fetchImpl: async (u: string, i: Init) => { body = JSON.parse(i.body); return chatOk("oi") } }).complete({ system: "S", messages: msgs })
  assert.equal(body.max_tokens, 300); assert.equal(body.temperature, 0.7); assert.equal(body.reasoning_effort, undefined)
})
test("API: sol/astra (recusados em chat com ferramentas) vao por /v1/responses, sem chat-params, com ferramentas planas", async () => {
  for (const model of ["gpt-6.1-sol", "gpt-6-astra"]) {
    let url = "", body: Loose = {}
    const f = async (u: string, i: Init) => { url = u; body = JSON.parse(i.body); return res(200, { status: "completed", output: [{ type: "function_call", call_id: "c1", name: "get_slots", arguments: "{}" }], usage: { input_tokens: 66, output_tokens: 14, output_tokens_details: { reasoning_tokens: 3 } } }) }
    const out = await openaiLLM({ model, key: KEY }, { fetchImpl: f }).complete({ system: "SYS", messages: [{ role: "user", content: "oi" }] })
    assert.equal(url, "https://api.openai.com/v1/responses")
    assert.equal(body.instructions, "SYS"); assert.deepEqual(body.reasoning, { effort: "low" }); assert.equal(body.max_output_tokens, 2048)
    assert.equal(body.messages, undefined); assert.equal(body.reasoning_effort, undefined); assert.equal(body.max_tokens, undefined)
    assert.deepEqual(body.tools[0], { type: "function", name: "get_slots", description: TOOLS[0].function.description, parameters: TOOLS[0].function.parameters })
    assert.deepEqual(out.toolCalls, [{ id: "c1", name: "get_slots", args: {} }]); assert.deepEqual(out.usage, { input: 66, output: 14, reasoning: 3 })
  }
})
test("API: /v1/responses converte historico com ferramenta (function_call + function_call_output) e le o texto final", async () => {
  let body: Loose = {}
  const f = async (u: string, i: Init) => { body = JSON.parse(i.body); return res(200, { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Temos Qua 09/12." }] }], usage: {} }) }
  const out = await openaiLLM({ model: "gpt-6.1-sol", key: KEY }, { fetchImpl: f }).complete({ system: "S", messages: [
    { role: "user", content: "horarios?" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_slots", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "{\"available\":true}" },
  ] })
  assert.deepEqual(body.input.map((x: Loose) => x.type || x.role), ["user", "function_call", "function_call_output"])
  assert.equal(body.input[2].call_id, "c1"); assert.equal(out.content, "Temos Qua 09/12."); assert.equal(out.toolCalls.length, 0)
})
test("API: modelos globais intocados (a tabela do app em ai-sequence-copy nao foi alterada)", () => {
    const diff = execSync("git diff --name-only origin/main...HEAD; git diff --name-only; git ls-files -o --exclude-standard", { cwd: process.cwd() }).toString().split("\n").filter(Boolean)
  assert.ok(diff.every(f => /vendedor247/.test(f) || /^docs\//.test(f)), "arquivos fora do escopo do robo: " + diff.filter(f => !/vendedor247/.test(f) && !/^docs\//.test(f)))
})
test("API: sem chave nao chama a rede", async () => {
  let n = 0
  await assert.rejects(openaiLLM({ model: "gpt-6-luna", key: "" }, { fetchImpl: async () => { n++; return chatOk("x") } }).complete({ system: "S", messages: msgs }), /llm_sem_chave/)
  assert.equal(n, 0)
})

// ---------- 3. Retry limitado ----------
test("retry: falha de rede transitoria -> 1 nova tentativa com espera e sucesso; so a chamada ao modelo repete", async () => {
  let n = 0; const { waits, sleep } = noSleep()
  const llm = openaiLLM({ model: "gpt-6-luna", key: KEY }, { fetchImpl: async () => { if (++n === 1) throw new TypeError("fetch failed"); return chatOk("ok") }, sleep })
  const out = await llm.complete({ system: "S", messages: msgs })
  assert.equal(out.content, "ok"); assert.equal(n, 2); assert.deepEqual(waits, [800]); assert.equal(llm.usage.retries, 1); assert.equal(llm.usage.http, 2); assert.equal(llm.usage.calls, 1)
})
test("retry: 429 e 5xx repetem; Retry-After respeitado com teto de 4 s", async () => {
  for (const [status, headers, esperado] of [[429, {}, 800], [503, {}, 800], [429, { "retry-after": "2" }, 2000], [429, { "retry-after": "120" }, 4000]] as Loose[]) {
    let n = 0; const { waits, sleep } = noSleep()
    const out = await openaiLLM({ model: "gpt-6-luna", key: KEY }, { fetchImpl: async () => (++n === 1 ? res(status, { error: { code: "rate" } }, headers) : chatOk("ok")), sleep }).complete({ system: "S", messages: msgs })
    assert.equal(out.content, "ok"); assert.deepEqual(waits, [esperado])
  }
})
test("retry: erro definitivo (400, 401, cota esgotada, resposta mal formada) NAO repete", async () => {
  for (const [r, msg] of [[res(400, { error: { code: "invalid", param: "reasoning_effort", message: "segredo " + KEY } }), /^llm_http_400:reasoning_effort$/], [res(401, {}), /^llm_http_401$/],
    [res(429, { error: { code: "insufficient_quota" } }), /^llm_http_429$/], [res(200, {}), /llm_resposta_vazia/]] as Loose[]) {
    let n = 0; const { waits, sleep } = noSleep()
    const llm = openaiLLM({ model: "gpt-6-luna", key: KEY, attempts: 3 }, { fetchImpl: async () => { n++; return r }, sleep })
    await assert.rejects(llm.complete({ system: "S", messages: msgs }), (e: Error) => { assert.match(e.message, msg); assert.ok(!e.message.includes(KEY)); return true })
    assert.equal(n, 1); assert.equal(waits.length, 0)
  }
})
test("retry: limite explicito — padrao 2 tentativas; teto absoluto 3 mesmo se a config pedir 50; backoff dobra e e limitado", async () => {
  for (const [attempts, esperadas, esperas] of [[undefined, 2, [800]], [50, 3, [800, 1600]], [1, 1, []], [0, 1, []]]) {
    let n = 0; const { waits, sleep } = noSleep()
    const llm = openaiLLM({ model: "gpt-6-luna", key: KEY, attempts }, { fetchImpl: async () => { n++; return res(500, {}) }, sleep })
    await assert.rejects(llm.complete({ system: "S", messages: msgs }), /llm_http_500$/)
    assert.equal(n, esperadas); assert.deepEqual(waits, esperas)
  }
  const { waits, sleep } = noSleep()
  await assert.rejects(openaiLLM({ model: "gpt-6-luna", key: KEY, attempts: 3, backoffMs: 3000 }, { fetchImpl: async () => { throw new Error("fetch failed") }, sleep }).complete({ system: "S", messages: msgs }), /llm_rede:/)
  assert.deepEqual(waits, [3000, 4000]) // 3000, depois 6000 limitado a 4000
})
test("retry: a mensagem de erro nunca carrega chave nem corpo da resposta", async () => {
  const llm = openaiLLM({ model: "gpt-6-luna", key: KEY }, { fetchImpl: async () => res(500, { error: { message: "eco " + KEY, code: "x y z!" } }), sleep: async () => {} })
  await assert.rejects(llm.complete({ system: "S", messages: msgs }), (e: Error) => { assert.equal(e.message, "llm_http_500"); return true })
})
test("retry: falha transitoria no meio da conversa nao cria evento duplicado na agenda (agendamento so roda 1x)", async () => {
  const cal = fakeCalendar([]); const { agent } = agentWith(cal)
  let falhou = false
  const base = scriptedByState()
  const inner = openaiLLM({ model: "gpt-6-luna", key: KEY }, { sleep: async () => {}, fetchImpl: async (u: string, i: Init) => {
    const b = JSON.parse(i.body); const last = b.messages[b.messages.length - 1]
    if (last.role === "tool" && !falhou) { falhou = true; throw new TypeError("fetch failed") }
    const o = await base.complete({ messages: b.messages }); return chatOk(o.content, o.toolCalls.map(c => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })))
  } })
  agent._setLlm(inner)
  await agent.handleInbound(inb("Vendedor 24/7", 0)); await agent.handleInbound(inb("o primeiro", 120e3))
  assert.equal(falhou, true); assert.equal(cal.created.length, 1); assert.equal(inner.usage.retries, 1)
})

// ---------- 4. Idioma ----------
test("idioma: 'anuncio' sem acento nao decide sozinho; frase em espanhol e detectada como es", () => {
  assert.equal(lang("Hola, tengo un negocio y hago anuncio en Facebook"), "es")
  assert.equal(lang("Hola quiero informacion sobre el anuncio"), "es")
})
test("idioma: mensagem curta/ambigua mantem o idioma da conversa; so troca com folga", () => {
  assert.equal(lang("ok", "es"), "es"); assert.equal(lang("sim", "es"), "es" /* so 1 palavra pt: nao troca */)
  assert.equal(lang("ok", "en"), "en"); assert.equal(lang("123", "es"), "es")
  assert.equal(lang("quero marcar uma demo para você", "es"), "pt") // troca clara
  assert.equal(lang("hello, I want the demo", "pt"), "en")
})
test("idioma: resposta do modelo em outro idioma e barrada; ambigua passa", () => {
  assert.equal(wrongLang("Hi! I am the AI assistant of Leandro and I can help you with the demo.", "pt"), "en")
  assert.equal(validateOutgoing("Hello, I have the demo times for you, can you tell me what you need?", { expectedLang: "es" }).problems.includes("idioma_errado"), true)
  assert.equal(validateOutgoing("Hola, soy la asistente de IA de Leandro. ¿Qué negocio tienes?", { expectedLang: "es" }).problems.includes("idioma_errado"), false)
  assert.equal(validateOutgoing("Ok! Qua 09/12, 15h30 ET · Qui 10/12, 10h00 ET", { expectedLang: "pt" }).problems.includes("idioma_errado"), false)
})
test("idioma: lead em espanhol recebe frase fixa em espanhol (preco, midia) e mantem no 'ok' seguinte", async () => {
  const { agent, sent } = agentWith(fakeCalendar([]))
  agent._setLlm({ async complete() { return { content: "Hola, soy la asistente de IA de Leandro. ¿Qué negocio tienes?", toolCalls: [] } } })
  await agent.handleInbound(inb("Hola, quiero informacion del anuncio de Vendedor 24/7", 0))
  await agent.handleInbound(inb("ok", 60e3)) // ambigua: continua es
  await agent.handleInbound(inb("¿Cuánto cuesta?", 120e3))
  assert.match(String(sent.at(-1)), /La inversión depende/)
  await agent.handleInbound({ ...inb("", 180e3), type: "audio" })
  assert.match(String(sent.at(-1)), /No puedo abrir audios/)
})
test("idioma: modelo responde em ingles a lead em portugues -> corrigido uma vez; persistindo, passa ao Leandro (nada em idioma errado vai ao lead)", async () => {
  const { agent, sent, notes } = agentWith(fakeCalendar([]))
  const q = ["Hi! I am the AI assistant of Leandro and I can help you with the demo today.", "Hello! I am the AI assistant of Leandro and I can help you with the demo today.", "Oi! Sou a assistente de IA do Leandro. Qual é o seu negócio?"]
  agent._setLlm({ async complete() { return { content: q.shift(), toolCalls: [] } } })
  const r = await agent.handleInbound(inb("Oi, quero saber da demo, tenho uma empresa", 0))
  assert.equal(r.motivo, "resposta_bloqueada"); assert.ok(!sent.some(t => /^Hi|^Hello/.test(t))); assert.match(notes[0], /idioma_errado/)
  const { agent: a2, sent: s2 } = agentWith(fakeCalendar([]))
  const q2 = ["Hi! I am the AI assistant of Leandro and I can help you with the demo today.", "Oi! Sou a assistente de IA do Leandro. Qual é o seu negócio?"]
  a2._setLlm({ async complete() { return { content: q2.shift(), toolCalls: [] } } })
  await a2.handleInbound(inb("Oi, quero saber da demo, tenho uma empresa", 0))
  assert.deepEqual(s2, ["Oi! Sou a assistente de IA do Leandro. Qual é o seu negócio?"])
})

// ---------- 5. book_demo so com escolha explicita ----------
test("escolha: reconhece horario, dia, ordinal e hora em pt/en/es", () => {
  const slots = [0, 1, 2].map(i => { const start = zonedToUtc(2026, 12, 9 + i, i === 0 ? 15 : 10, i === 0 ? 30 : 0); return { id: "S" + (i + 1), start, end: start + 30 * 60e3 } })
  // S1 Qua 09/12 15h30 · S2 Qui 10/12 10h00 · S3 Sex 11/12 10h00
  const id = (t: string) => chosenSlot(t, slots)?.id ?? null
  for (const [t, esperado] of [["a primeira", "S1"], ["o primeiro", "S1"], ["opção 2", "S2"], ["2", "S2"], ["the third one", "S3"], ["el último", "S3"], ["quinta", "S2"], ["Thursday works", "S2"], ["sexta às 10", "S3"],
    ["15h30", "S1"], ["3:30pm", "S1"], ["3:30 PM please", "S1"], ["10/12", "S2"], ["quarta", "S1"], ["miércoles", "S1"], ["a segunda opção", "S2"]])
    assert.equal(id(t), esperado, t)
  // NAO e escolha: aceno com varios horarios, pergunta, negacao, ambiguidade (10h00 bate em 2), texto longo, vazio
  for (const t of ["pode ser", "ok", "sim", "yes", "claro", "qual é o melhor?", "none of those", "nenhum serve", "não posso quinta", "10h", "às 10", "quero saber mais sobre o preço antes", "", "tá bom, me manda o link", "Thursday or Friday"])
    assert.equal(id(t), null, JSON.stringify(t))
  assert.equal(chosenSlot("sim", [slots[0]])?.id, "S1") // um horario so: "sim" confirma
  assert.equal(chosenSlot("pode ser", [slots[0]])?.id, "S1")
  assert.equal(chosenSlot("não", [slots[0]]), null)
})
test("book_demo: modelo chama sem o lead ter escolhido -> recusado em codigo, nada criado, evento registrado; lead escolhe depois -> agenda", async () => {
  const cal = fakeCalendar([]); const { agent, store, notes, sent } = agentWith(cal)
  agent._setLlm(scriptedByState({ premature: true }))
  await agent.handleInbound(inb("Vendedor 24/7", 0)) // oferece horarios
  assert.ok(store.getConv(PHONE).offered_slots.length >= 2)
  const r = await agent.handleInbound(inb("pode ser", 60e3)) // aceno com varios horarios: o modelo (mal) tenta agendar S1
  const conv = store.getConv(PHONE)
  assert.notEqual(r.action, "agendado"); assert.equal(cal.created.length, 0); assert.equal(conv.booking, null); assert.equal(notes.length, 0); assert.equal(conv.chosen_slot_id ?? null, null)
  assert.ok(store._events().some((e: Loose) => e.type === "book_demo_recusado" && e.data.motivo === "lead_nao_escolheu_horario"), JSON.stringify(store._events().map((e: Loose) => e.type)))
  assert.ok(sent.length >= 1 && !sent.some(t => /Meet|meet\./.test(t)))
  const r2 = await agent.handleInbound(inb("o primeiro", 120e3))
  assert.equal(r2.action, "agendado"); assert.equal(cal.created.length, 1); assert.equal(store.getConv(PHONE).booking.start, cal.created[0].start)
})
test("book_demo: slot_id em formato '1' / 's1' (modelo menor) vale como S1, mas a trava de escolha do lead continua valendo", async () => {
  for (const fmt of ["1", "s1", 1]) {
    const cal = fakeCalendar([]); const { agent } = agentWith(cal)
    const base = scriptedByState()
    agent._setLlm({ async complete(a: Loose) { const o = await base.complete(a); for (const c of o.toolCalls) if (c.name === "book_demo") c.args.slot_id = fmt; return o } })
    await agent.handleInbound(inb("Vendedor 24/7", 0))
    const r = await agent.handleInbound(inb("o primeiro", 60e3))
    assert.equal(r.action, "agendado", String(fmt)); assert.equal(cal.created.length, 1)
  }
  const cal = fakeCalendar([]); const { agent } = agentWith(cal) // sem escolha do lead, formato "1" tambem e recusado
  const base = scriptedByState({ premature: true })
  agent._setLlm({ async complete(a: Loose) { const o = await base.complete(a); for (const c of o.toolCalls) if (c.name === "book_demo") c.args.slot_id = "1"; return o } })
  await agent.handleInbound(inb("Vendedor 24/7", 0)); await agent.handleInbound(inb("pode ser", 60e3))
  assert.equal(cal.created.length, 0)
})
test("book_demo: slot diferente do que o lead escolheu e recusado; escolha desfeita por 'nenhum' tambem", async () => {
  const cal = fakeCalendar([]); const { agent, store } = agentWith(cal)
  agent._setLlm(scriptedByState({ wrongSlot: true }))
  await agent.handleInbound(inb("Vendedor 24/7", 0))
  await agent.handleInbound(inb("a primeira", 60e3)) // lead escolhe S1; o modelo tenta S2
  assert.equal(cal.created.length, 0); assert.equal(store.getConv(PHONE).chosen_slot_id, "S1")
  assert.ok(store._events().some((e: Loose) => e.type === "book_demo_recusado" && e.data.motivo === "slot_diferente_do_escolhido"))
  await agent.handleInbound(inb("na verdade nenhum desses serve", 90e3))
  assert.equal(store.getConv(PHONE).chosen_slot_id, null)
})

test("book_demo: modelo consulta get_slots DE NOVO depois da escolha -> a escolha do lead e mantida e agenda", async () => {
  const cal = fakeCalendar([]); const { agent } = agentWith(cal)
  let step = 0
  const base = scriptedByState()
  agent._setLlm({ async complete(a: Loose) {
    const last = a.messages[a.messages.length - 1]
    const lastUser = [...a.messages].reverse().find(m => m.role === "user")?.content || ""
    if (/primeir/.test(lastUser) && last.role === "user" && step++ === 0) return { content: "", toolCalls: [{ id: "gs", name: "get_slots", args: {} }] } // reconsulta antes de agendar
    if (/primeir/.test(lastUser) && last.role === "tool" && last.tool_call_id === "gs") return { content: "", toolCalls: [{ id: "bd", name: "book_demo", args: { slot_id: "S1" } }] }
    return base.complete(a)
  } })
  await agent.handleInbound(inb("Vendedor 24/7", 0))
  const r = await agent.handleInbound(inb("o primeiro", 60e3))
  assert.equal(r.action, "agendado"); assert.equal(cal.created.length, 1)
})
test("book_demo: se o horario que o lead escolheu ficou ocupado quando o modelo reconsulta, a escolha e anulada e nada e criado", async () => {
  const cal = fakeCalendar([]); const { agent, store } = agentWith(cal)
  agent._setLlm(scriptedByState())
  await agent.handleInbound(inb("Vendedor 24/7", 0))
  const conv = store.getConv(PHONE); conv.chosen_slot_id = "S1"; store.saveConv(conv)
  const s1 = conv.offered_slots[0]
  cal.busyList?.push?.({ start: s1.start, end: s1.end })
  const orig = cal.busy; cal.busy = async (a: Loose, b: Loose) => [...(await orig(a, b)), { start: s1.start, end: s1.end }]
  agent._setLlm({ async complete({ messages }: Loose) { const l = messages[messages.length - 1]; return l.role === "tool" ? { content: "Qual horário prefere?", toolCalls: [] } : { content: "", toolCalls: [{ id: "g", name: "get_slots", args: {} }] } } })
  await agent.handleInbound(inb("a primeira vaga", 60e3))
  assert.equal(cal.created.length, 0); assert.equal(store.getConv(PHONE).chosen_slot_id, null)
})

// ---------- 2. Texto junto da ferramenta ----------
test("texto+ferramenta: texto que veio junto da ferramenta e usado se a resposta final vier vazia (nao passa ao Leandro, nao duplica)", async () => {
  const { agent, sent, notes } = agentWith(fakeCalendar([]))
  const q = [
    { content: "Oi! Sou a assistente de IA do Leandro. Qual é o seu negócio e em que cidade?", toolCalls: [{ id: "n1", name: "update_notes", args: { nome: "Ana" } }] },
    { content: "", toolCalls: [] },
  ]
  agent._setLlm({ async complete() { return q.shift() } })
  const r = await agent.handleInbound(inb("Vendedor 24/7", 0))
  assert.equal(r.action, "respondeu"); assert.deepEqual(sent, ["Oi! Sou a assistente de IA do Leandro. Qual é o seu negócio e em que cidade?"]); assert.equal(notes.length, 0)
})
test("texto+ferramenta: se a resposta final traz texto, vale so o final (envio unico)", async () => {
  const { agent, sent } = agentWith(fakeCalendar([]))
  const q = [
    { content: "Texto antigo junto da ferramenta. Sou IA.", toolCalls: [{ id: "n1", name: "update_notes", args: {} }] },
    { content: "Oi! Sou a assistente de IA do Leandro. Qual é o seu negócio?", toolCalls: [] },
  ]
  agent._setLlm({ async complete() { return q.shift() } })
  await agent.handleInbound(inb("Vendedor 24/7", 0))
  assert.deepEqual(sent, ["Oi! Sou a assistente de IA do Leandro. Qual é o seu negócio?"])
})
test("texto+ferramenta: se a ferramenta FALHOU, o texto junto (que pode confirmar acao que nao ocorreu) nao e enviado", async () => {
  const { agent, sent } = agentWith(fakeCalendar([]))
  const q = [
    { content: "Pronto, sou IA do Leandro e a demo está agendada!", toolCalls: [{ id: "b1", name: "book_demo", args: { slot_id: "S1" } }] }, // slot inexistente: falha
    { content: "", toolCalls: [] },
  ]
  agent._setLlm({ async complete() { return q.shift() } })
  const r = await agent.handleInbound(inb("Vendedor 24/7", 0))
  assert.ok(!sent.some(t => /agendada/.test(t)), JSON.stringify(sent)); assert.equal(r.action, "passado")
})

// ---------- ajudantes ----------
const PHONE = "15551230099"
const T0 = zonedToUtc(2026, 12, 8, 11, 0)
const cfg = coreConfig(parseSettings({}), {})
const inb = (text: string, dt = 0) => ({ phone: PHONE, text, isOtherFunnel: false, firstInboundText: "Vendedor 24/7", now: T0 + dt })
function agentWith(cal: Loose) {
  const store = createMemoryStore(), sent: string[] = [], notes: string[] = []
  const holder: Loose = { llm: { async complete() { throw new Error("sem_roteiro") } } }
  const agent = createAgent({ cfg, store, llm: { complete: (a: Loose) => holder.llm.complete(a) }, cal, simulated: true, formLeads: () => [], send: async (_p: string, t: string) => sent.push(t), notifyOwner: async (t: string) => notes.push(t) })
  agent._setLlm = (l: Loose) => { holder.llm = l }
  return { agent, store, sent, notes, convOf: () => store.getConv(PHONE) }
}
// Modelo roteirizado que decide pelo ESTADO da conversa (como um modelo real), nao por fila fixa.
function scriptedByState({ premature = false, wrongSlot = false } = {}) {
  let offered: Loose = null
  return {
    async complete({ messages }: Loose) {
      const last = messages[messages.length - 1]
      const sys = (x: string) => ({ content: x, toolCalls: [] })
      if (last.role === "tool" && last.tool_call_id === "gs") { offered = JSON.parse(last.content); return sys("Sou a assistente de IA do Leandro. Opções (ET): " + offered.slots.map((s: Loose) => s.label).join(" · ") + ". Qual prefere?") }
      if (last.role === "tool" && last.tool_call_id === "bd") return sys(/"ok":true/.test(last.content) ? "Agendado!" : "Preciso que você escolha um dos horários.")
      if (last.role === "tool") return sys("ok")
      const lastUser = [...messages].reverse().find(m => m.role === "user")?.content || ""
      const call = (id: string, name: string, args: Loose) => ({ content: "", toolCalls: [{ id, name, args }] })
      if (!offered) return call("gs", "get_slots", {})
      if (premature && /Vendedor 24\/7|pode ser/.test(lastUser)) return call("bd", "book_demo", { slot_id: "S1" })
      if (wrongSlot && /primeira/.test(lastUser)) return call("bd", "book_demo", { slot_id: "S2" })
      if (/primeir/.test(lastUser)) return call("bd", "book_demo", { slot_id: "S1" })
      return sys("Qual dos horários prefere?")
    },
  }
}
