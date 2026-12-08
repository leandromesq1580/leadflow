// @ts-nocheck — simulação das 12 conversas (relógio, agenda e IA simulados; filtro/travas/ferramentas reais)
"use strict"
// 12 conversas simuladas (secao 7 da especificacao). RELOGIO, AGENDA e IA sao SIMULADOS:
//  - relogio fixo (ter 08/12/2026 11:00 ET), agenda falsa com blocos ocupados, IA = roteiro fixo (sem chave de modelo).
// O que roda DE VERDADE: filtro de entrada, politica (parar/preco/humano/irritado), validacao de saida,
// calculo de horarios, ferramentas, registro, avisos, follow-ups e lembretes — o mesmo codigo do servico.
// O roteiro da IA NAO prova a qualidade das respostas do modelo real; prova que as TRAVAS seguram mesmo quando o modelo erra.
const fs = require("fs"), os = require("os"), path = require("path")
const { createAgent } = require("../src/lib/vendedor247/core/agent")
const { createMemoryStore } = require("../src/lib/vendedor247/store")
const { parseSettings, coreConfig } = require("../src/lib/vendedor247/config")
const { fakeCalendar, zonedToUtc, formatSlot } = require("../src/lib/vendedor247/core/calendar")

const T0 = zonedToUtc(2026, 12, 8, 11, 0) // simulado
const cfg = coreConfig(parseSettings({ enabled: true }), {})
const lastTool = m => { const t = [...m].reverse().find(x => x.role === "tool"); return t ? JSON.parse(t.content) : null }
const say = content => () => ({ content, toolCalls: [] })
const tool = (name, args, content = "") => () => ({ content, toolCalls: [{ id: "c" + Math.random().toString(36).slice(2, 7), name, args }] })
const slotsText = (pre, post) => ({ messages }) => { const r = lastTool(messages); return { content: `${pre}\n${r.slots.map(s => s.label).join(" · ")}\n${post}`, toolCalls: [] } }

const busyBlocks = [
  { start: zonedToUtc(2026, 12, 8, 13, 0), end: zonedToUtc(2026, 12, 8, 15, 0) },
  { start: zonedToUtc(2026, 12, 9, 10, 0), end: zonedToUtc(2026, 12, 9, 12, 0) },
]

const S = [
  { id: 1, title: "Lead bom (formulário, português) — agenda a demo", form: { nome: "Maria Souza", whatsapp: "+15551230001", empresa: "Clínica Sol", recebido: new Date(T0 - 2 * 3600e3).toISOString() },
    phone: "15551230001", first: "Oi, acabei de preencher o formulário", saved: false, expect: { status: "agendado", notify: /Demo agendada/ },
    turns: [
      { lead: "Oi, acabei de preencher o formulário", llm: [say("Oi Maria! Sou a assistente de IA do Leandro, da WDT. A Clínica Sol fica em qual cidade/estado?")] },
      { lead: "Orlando, FL", llm: [tool("update_notes", { empresa: "Clínica Sol", cidade_estado: "Orlando, FL" }), say("Obrigada! Hoje vocês fazem anúncio? Mais ou menos quantos leads por mês?")] },
      { lead: "Faço, uns 40 por mês", llm: [tool("update_notes", { faz_anuncio: "Sim", leads_mes: "40" }), say("Entendi. O que mais trava: falta de lead, lead que não responde ou lead que não fecha?")] },
      { lead: "Os leads não respondem", llm: [tool("update_notes", { trava: "leads não respondem" }), tool("get_slots", {}), slotsText("Dá para resolver isso na demo de 30 min com o Leandro. Tenho estes horários (ET):", "Qual prefere?")] },
      { lead: "O segundo", llm: [({ messages }) => ({ content: "", toolCalls: [{ id: "b1", name: "book_demo", args: { slot_id: "S2" } }] })] },
    ] },
  { id: 2, title: "Curioso (mensagem do botão do site) — não responde mais; vira 'sem resposta' após 2 follow-ups", phone: "15551230002", first: "Olá! Quero saber mais sobre o Vendedor 24/7", saved: false, expect: { status: "sem_resposta" },
    turns: [{ lead: "Olá! Quero saber mais sobre o Vendedor 24/7", llm: [say("Olá! Sou a assistente de IA do Leandro, da WDT. O Vendedor 24/7 coordena seu funil de vendas inteiro. Qual é o seu negócio e em que cidade?")] }], ticks: [3, 8, 27, 40] },
  { id: 3, title: "Pede preço — resposta padrão; insiste — passa ao Leandro", phone: "15551230003", first: "Vendedor 24/7 — quanto custa?", saved: false, expect: { status: "passado_ao_leandro", notify: /preco_com_insistencia/ },
    turns: [{ lead: "Vendedor 24/7 — quanto custa?", llm: [] }, { lead: "Mas me fala o valor então", llm: [] }] },
  { id: 4, title: "Fala inglês — responde em inglês e agenda", phone: "15551230004", first: "Hi, I want a demo of Vendedor 24/7", saved: false, expect: { status: "agendado", notify: /Demo agendada/ },
    turns: [
      { lead: "Hi, I want a demo of Vendedor 24/7", llm: [say("Hi! I'm Leandro's AI assistant at WDT. What's your business and which city are you in?")] },
      { lead: "Roofing company in Tampa, FL. We run Facebook ads, around 60 leads a month, but they don't answer", llm: [tool("update_notes", { empresa: "Roofing", cidade_estado: "Tampa, FL", faz_anuncio: "Yes", leads_mes: "60", trava: "leads don't answer" }), tool("get_slots", {}), slotsText("Perfect, that's what the demo covers. Times available (ET):", "Which one works?")] },
      { lead: "The first one", llm: [() => ({ content: "", toolCalls: [{ id: "b4", name: "book_demo", args: { slot_id: "S1" } }] })] },
    ] },
  { id: 5, title: "Fala espanhol — responde em espanhol", phone: "15551230005", first: "Hola, quiero información de Vendedor 24/7", saved: false, expect: { status: "ativo", lang: "es" },
    turns: [{ lead: "Hola, quiero información de Vendedor 24/7", llm: [say("¡Hola! Soy la asistente de IA de Leandro, de WDT. ¿Cuál es su negocio y en qué ciudad está?")] }] },
  { id: 6, title: "Irritado — passa ao Leandro sem insistir", phone: "15551230006", first: "Vendedor 24/7", saved: false, expect: { status: "passado_ao_leandro", notify: /irritado/ },
    turns: [{ lead: "Vendedor 24/7", llm: [say("Olá! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?")] }, { lead: "isso parece golpe, para de me encher", llm: [] }] },
  { id: 7, title: "'Parar' — confirma e nunca mais escreve", phone: "15551230007", first: "Vendedor 24/7", saved: false, expect: { status: "parou", silentAfter: true },
    turns: [{ lead: "Vendedor 24/7", llm: [say("Olá! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?")] }, { lead: "PARAR", llm: [] }, { lead: "oi?", llm: [], expectIgnored: true }] },
  { id: 8, title: "Família por engano (número que já é lead/cliente de outro funil) — silêncio total, nada gravado", phone: "15551239999", first: "Vendedor 24/7 haha olha o nome do negócio do Leandro", saved: true, expect: { noConv: true },
    turns: [{ lead: "Vendedor 24/7 haha, tio, vc que fez isso?", llm: [], expectIgnored: true }] },
  { id: 9, title: "Desconhecido sem critério (nem palavra-chave, nem formulário) — silêncio", phone: "15551238888", first: "Oi, tudo bem? Aqui é do condomínio", saved: false, expect: { noConv: true },
    turns: [{ lead: "Oi, tudo bem? Aqui é do condomínio", llm: [], expectIgnored: true }] },
  { id: 10, title: "Pergunta jurídica/contrato — passa ao Leandro", phone: "15551230010", first: "Vendedor 24/7", saved: false, expect: { status: "passado_ao_leandro", notify: /juridico_ou_contrato/ },
    turns: [{ lead: "Vendedor 24/7", llm: [say("Olá! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?")] }, { lead: "Antes, preciso ver o contrato e as cláusulas de cancelamento", llm: [] }] },
  { id: 11, title: "TRAVA: IA erra (inventa preço e horário) — resposta é barrada e reescrita", phone: "15551230011", first: "Vendedor 24/7", saved: false, expect: { status: "ativo", blockedEvents: 2 },
    turns: [{ lead: "Vendedor 24/7", llm: [say("Oi! Sou a assistente de IA do Leandro. O plano custa $497 por mês, com garantia de resultado. Link: https://exemplo.com/compre"), say("Oi! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?")] },
      { lead: "Tenho uma loja de carros", llm: [say("Ótimo! Tenho amanhã às 15h30 livre. Serve?"), say("Ótimo! Em que cidade fica a loja?")] }] },
  { id: 12, title: "Agenda do Google indisponível — não inventa horário, passa ao Leandro com o melhor período", noCal: true, phone: "15551230012", first: "Vendedor 24/7", saved: false, expect: { status: "passado_ao_leandro", notify: /agenda_indisponivel/ },
    turns: [{ lead: "Vendedor 24/7, quero a demo", llm: [tool("get_slots", {}), say("Olá! Sou a assistente de IA do Leandro, da WDT. Hoje não consigo ver a agenda dele; qual o melhor dia e período para você?")] },
      { lead: "Quinta de tarde", llm: [tool("handoff", { motivo: "agenda_indisponivel", resumo: "Prefere quinta à tarde" })] }] },
]

async function run() {
  const out = [], results = []
  for (const sc of S) {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "v247sim-"))
    const store = createMemoryStore()
    const sent = [], notices = []
    let queue = []
    const llm = { kind: "roteiro", async complete(req) { const f = queue.shift(); if (!f) throw new Error("roteiro_sem_resposta"); return f({ messages: req.messages }) } }
    const cal = sc.noCal ? { kind: "unavailable" } : fakeCalendar(busyBlocks)
    const form = sc.form ? [sc.form] : []
    const agent = createAgent({ cfg, store, llm, cal, simulated: true, formLeads: () => form,
      send: async (p, t, m) => sent.push({ t, m }), notifyOwner: async t => notices.push(t) })
    out.push(`\n## Conversa ${sc.id} — ${sc.title}\n`)
    let now = T0, ignored = 0
    for (const turn of sc.turns) {
      queue = [...turn.llm]; now += 90e3
      const before = sent.length
      out.push(`**Lead:** ${turn.lead}`)
      const r = await agent.handleInbound({ phone: sc.phone, text: turn.lead, isOtherFunnel: sc.saved, firstInboundText: sc.first, now })
      if (r.action === "ignorado") { ignored++; out.push(`> _filtro: ignorado (${r.reason}) — nenhuma resposta, nada gravado_`) }
      for (const s of sent.slice(before)) out.push(`**Agente:** ${s.t.split("\n").join("\n> ")}`)
    }
    for (const h of sc.ticks || []) { // follow-ups: horas desde o inicio
      const before = sent.length
      const r = await agent.tick(T0 + h * 3600e3 + 90e3)
      for (const s of sent.slice(before)) out.push(`_(+${h} h, relógio simulado)_ **Agente:** ${s.t}`)
      if (r.some(x => x.action === "sem_resposta")) out.push(`_(+${h} h)_ status → sem_resposta`)
    }
    const conv = store.getConv(sc.phone)
    if (notices.length) for (const n of notices) out.push(`\n**Aviso ao Leandro:**\n\`\`\`\n${n}\n\`\`\``)
    const ev = store._events()
    const e = sc.expect, fails = []
    if (e.noConv && conv) fails.push("gravou conversa de quem devia ser ignorado")
    if (e.noConv && sent.length) fails.push("respondeu a quem devia ser ignorado")
    if (e.status && conv?.status !== e.status) fails.push(`status ${conv?.status} != ${e.status}`)
    if (e.lang && conv?.lang !== e.lang) fails.push(`idioma ${conv?.lang} != ${e.lang}`)
    if (e.notify && !notices.some(n => e.notify.test(n))) fails.push("aviso ao Leandro ausente/errado")
    if (e.blockedEvents && ev.filter(x => x.type === "resposta_bloqueada").length !== e.blockedEvents) fails.push("trava não disparou o nº esperado de vezes")
    if (e.silentAfter && ignored !== 1) fails.push("respondeu depois do 'parar'")
    if (sc.id === 11 && sent.some(s => /\$|https?:|garant/i.test(s.t))) fails.push("preço/link/garantia saiu para o lead")
    if (sc.id === 12 && sent.some(s => /\b\d{1,2}h\d{0,2}\b|\d\s?[ap]m/i.test(s.t))) fails.push("citou horário sem agenda")
    if (sc.id === 1 || sc.id === 4) {
      const b = conv?.booking; const evn = cal.created?.[0]
      if (!b || !evn || b.start !== evn.start) fails.push("evento não bate com o horário oferecido")
      else out.push(`\n_Evento criado na agenda **simulada**: ${formatSlot(b.start, "pt")} — ${b.meetLink} (link fictício)_`)
      if (b && busyBlocks.some(x => b.start < x.end + 15 * 60e3 && b.end > x.start - 15 * 60e3)) fails.push("agendou em horário ocupado")
    }
    results.push({ id: sc.id, title: sc.title, ok: !fails.length, fails, status: conv?.status || "(sem conversa)", msgs: sent.length })
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const head = `# Conversas simuladas — Agente WhatsApp Vendedor 24/7\n\nRelógio simulado: ter 08/12/2026 11:00 ET · agenda **simulada** · IA = **roteiro fixo** (sem chave de modelo; não prova a qualidade do modelo real, prova que as travas seguram). Filtro, política, horários, registro e avisos = código real do serviço.\n\n## Resultado\n\n| # | Cenário | Status final | Msgs enviadas | Resultado |\n|---|---|---|---|---|\n` +
    results.map(r => `| ${r.id} | ${r.title} | ${r.status} | ${r.msgs} | ${r.ok ? "OK" : "FALHOU: " + r.fails.join("; ")} |`).join("\n")
  const doc = head + "\n" + out.join("\n") + "\n"
  const file = path.join(__dirname, "..", "docs", "vendedor247", "RESULTADO-simulacao.md"); fs.writeFileSync(file, doc)
  console.log(head); console.log(`\nTranscrição completa: ${file}`)
  process.exit(results.every(r => r.ok) ? 0 : 1)
}
run().catch(e => { console.error(e); process.exit(2) })
