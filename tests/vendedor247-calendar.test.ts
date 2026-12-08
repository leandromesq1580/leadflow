// @ts-nocheck — Google Agenda do agente: cliente real com fetch FALSO (nenhuma chamada de rede) + fallback sem credencial.
"use strict"
const test = require("node:test")
const assert = require("node:assert")
const { googleCalendar, makeCalendar, offerSlots, zonedToUtc, zoneParts, formatSlot } = require("../src/lib/vendedor247/core/calendar")
const { createAgent } = require("../src/lib/vendedor247/core/agent")
const { createMemoryStore } = require("../src/lib/vendedor247/store")
const { parseSettings, coreConfig } = require("../src/lib/vendedor247/config")

const NOW = zonedToUtc(2026, 12, 8, 11, 0) // ter 08/12 11:00 ET (relogio fixo)
const gcfg = { clientId: "cid", clientSecret: "csec", refreshToken: "rtok", calendarId: "primary" }
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

/** fetch falso: registra chamadas; `routes` decide a resposta por URL. */
function fakeFetch(routes) {
  const calls = []
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    for (const [re, fn] of routes) if (re.test(String(url))) return fn(init, calls.length)
    throw new Error("rota_nao_prevista: " + url)
  }
  f.calls = calls
  return f
}
const tokenOk = [/oauth2\.googleapis\.com\/token/, () => res(200, { access_token: "AT", expires_in: 3600 })]

test("google: freeBusy pede ET e converte ocupado; token via refresh_token", async () => {
  const busyIso = { start: new Date(zonedToUtc(2026, 12, 9, 10, 0)).toISOString(), end: new Date(zonedToUtc(2026, 12, 9, 11, 0)).toISOString() }
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(200, { calendars: { primary: { busy: [busyIso] } } })]])
  const cal = googleCalendar(gcfg, f)
  const busy = await cal.busy(NOW, NOW + 86400e3)
  assert.deepEqual(busy, [{ start: Date.parse(busyIso.start), end: Date.parse(busyIso.end) }])
  const tokenCall = f.calls[0]; assert.match(String(tokenCall.init.body), /grant_type=refresh_token/)
  const fb = f.calls[1]; assert.equal(fb.init.headers.Authorization, "Bearer AT")
  assert.equal(JSON.parse(fb.init.body).timeZone, "America/New_York")
})

test("google: token e reaproveitado entre chamadas (1 troca so)", async () => {
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(200, { calendars: { primary: { busy: [] } } })]])
  const cal = googleCalendar(gcfg, f); await cal.busy(NOW, NOW + 1e6); await cal.busy(NOW, NOW + 1e6)
  assert.equal(f.calls.filter(c => /oauth2/.test(c.url)).length, 1)
})

test("google: freeBusy com erro DENTRO da agenda (notFound) NAO pode virar 'tudo livre'", async () => {
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(200, { calendars: { primary: { errors: [{ domain: "global", reason: "notFound" }], busy: [] } } })]])
  const cal = googleCalendar(gcfg, f)
  const r = await offerSlots(cal, coreConfig(parseSettings({}), {}).calendar, NOW)
  assert.equal(r.ok, false, "agenda com erro nao pode gerar horarios")
  assert.match(r.reason, /^erro_agenda:/)
})

test("google: freeBusy sem a agenda na resposta tambem nao vira 'tudo livre'", async () => {
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(200, { calendars: {} })]])
  const r = await offerSlots(googleCalendar(gcfg, f), coreConfig(parseSettings({}), {}).calendar, NOW)
  assert.equal(r.ok, false)
})

test("google: criar evento = 30 min, ET, Meet pedido, requestId estavel, e devolve o link", async () => {
  const start = zonedToUtc(2026, 12, 9, 14, 0), end = start + 30 * 60e3
  const f = fakeFetch([tokenOk, [/calendars\/primary\/events/, () => res(200, { id: "evt1", hangoutLink: "https://meet.google.com/abc-defg-hij", htmlLink: "https://calendar.google.com/e/1" })]])
  const cal = googleCalendar(gcfg, f)
  const ev = await cal.create({ start, end, summary: "Demo", description: "d", requestId: "v247-1-" + start })
  assert.deepEqual(ev, { eventId: "evt1", meetLink: "https://meet.google.com/abc-defg-hij", htmlLink: "https://calendar.google.com/e/1" })
  const call = f.calls[1]; assert.match(call.url, /conferenceDataVersion=1/); assert.match(call.url, /sendUpdates=none/)
  const body = JSON.parse(call.init.body)
  assert.equal(body.start.timeZone, "America/New_York"); assert.equal(body.end.timeZone, "America/New_York")
  assert.equal(Date.parse(body.end.dateTime) - Date.parse(body.start.dateTime), 30 * 60e3)
  assert.equal(body.conferenceData.createRequest.conferenceSolutionKey.type, "hangoutsMeet")
  assert.equal(body.conferenceData.createRequest.requestId, "v247-1-" + start)
  assert.equal(body.attendees, undefined)
})

test("google: com e-mail do lead convida (sendUpdates=all); link vindo de conferenceData tambem vale", async () => {
  const f = fakeFetch([tokenOk, [/events/, () => res(200, { id: "e2", conferenceData: { entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/zzz" }] } })]])
  const ev = await googleCalendar(gcfg, f).create({ start: NOW, end: NOW + 1800e3, summary: "x", attendeeEmail: "a@b.co", requestId: "r" })
  assert.equal(ev.meetLink, "https://meet.google.com/zzz")
  assert.match(f.calls[1].url, /sendUpdates=all/); assert.deepEqual(JSON.parse(f.calls[1].init.body).attendees, [{ email: "a@b.co" }])
})

test("google: evento sem link do Meet = erro (nunca confirma demo sem link)", async () => {
  const f = fakeFetch([tokenOk, [/events/, () => res(200, { id: "e3" })]])
  await assert.rejects(googleCalendar(gcfg, f).create({ start: NOW, end: NOW + 1800e3, summary: "x", requestId: "r" }), /google_sem_link_meet/)
})

test("google: falhas de token (401) e de API (500) viram erro; offerSlots devolve erro_agenda", async () => {
  const bad = fakeFetch([[/oauth2/, () => res(401, {})]])
  await assert.rejects(googleCalendar(gcfg, bad).busy(NOW, NOW + 1), /google_token_401/)
  const r1 = await offerSlots(googleCalendar(gcfg, bad), coreConfig(parseSettings({}), {}).calendar, NOW)
  assert.equal(r1.ok, false); assert.equal(r1.reason, "erro_agenda:google_token_401")
  const f500 = fakeFetch([tokenOk, [/freeBusy/, () => res(500, {})]])
  const r2 = await offerSlots(googleCalendar(gcfg, f500), coreConfig(parseSettings({}), {}).calendar, NOW)
  assert.equal(r2.reason, "erro_agenda:google_api_500")
})

test("google: segredos nunca aparecem em mensagem de erro", async () => {
  const bad = fakeFetch([[/oauth2/, () => res(400, { error: "invalid_grant", error_description: "rtok csec" })]])
  try { await googleCalendar(gcfg, bad).busy(NOW, NOW + 1) } catch (e) { assert.ok(!/rtok|csec|AT/.test(e.message)) }
})

test("horarios oferecidos a partir do Google respeitam ocupado, buffer, ET e seg-sex", async () => {
  const b = [{ start: new Date(zonedToUtc(2026, 12, 8, 13, 0)).toISOString(), end: new Date(zonedToUtc(2026, 12, 8, 17, 0)).toISOString() },
    { start: new Date(zonedToUtc(2026, 12, 9, 10, 0)).toISOString(), end: new Date(zonedToUtc(2026, 12, 9, 12, 0)).toISOString() }]
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(200, { calendars: { primary: { busy: b } } })]])
  const cfg = coreConfig(parseSettings({}), {}).calendar
  const r = await offerSlots(googleCalendar(gcfg, f), cfg, NOW)
  assert.equal(r.ok, true); assert.ok(r.slots.length >= 2)
  const busy = b.map(x => ({ start: Date.parse(x.start), end: Date.parse(x.end) }))
  for (const s of r.slots) {
    assert.equal(s.end - s.start, 30 * 60e3)
    assert.ok(!busy.some(x => s.start < x.end + 15 * 60e3 && s.end > x.start - 15 * 60e3))
    const p = zoneParts(s.start); assert.ok(p.h >= 10 && p.h < 17 && !["Sat", "Sun"].includes(p.wd))
    assert.match(formatSlot(s.start, "pt"), / ET$/)
  }
})

test("makeCalendar: so liga o Google com as 3 credenciais; faltando qualquer uma = unavailable", () => {
  assert.equal(makeCalendar({ mode: "google", ...gcfg }).kind, "google")
  for (const k of ["clientId", "clientSecret", "refreshToken"]) assert.equal(makeCalendar({ mode: "google", ...gcfg, [k]: "" }).kind, "unavailable", k)
  // so o refresh token no ambiente (sem client id/secret) tambem cai no fallback
  const c = coreConfig(parseSettings({}), { V247_GOOGLE_REFRESH_TOKEN: "x" }).calendar
  assert.equal(makeCalendar(c).kind, "unavailable")
  // ambiente vazio (producao hoje) = unavailable
  assert.equal(makeCalendar(coreConfig(parseSettings({}), {}).calendar).kind, "unavailable")
})

// ---------- fallback ponta a ponta, com o makeCalendar REAL e ambiente SEM credencial Google ----------

function agentSemGoogle(llmSteps) {
  const cfg = coreConfig(parseSettings({}), {}) // ambiente sem nenhuma V247_GOOGLE_*
  const store = createMemoryStore(), sent = [], notes = [], q = [...llmSteps]
  const llm = { async complete() { const f = q.shift(); if (!f) throw new Error("sem_roteiro"); return f() } }
  const agent = createAgent({ cfg, store, llm, cal: makeCalendar(cfg.calendar), simulated: true, formLeads: () => [], send: async (p, t) => sent.push(t), notifyOwner: async t => notes.push(t) })
  return { agent, store, sent, notes }
}
const tool = (name, args = {}) => () => ({ content: "", toolCalls: [{ id: name, name, args }] })
const say = c => () => ({ content: c, toolCalls: [] })
const inb = (o = {}) => ({ phone: "15551230077", text: "Vendedor 24/7, quero a demo", firstInboundText: "Vendedor 24/7", isOtherFunnel: false, now: NOW, ...o })

test("fallback: sem Google, get_slots diz indisponivel, nada de horario ao lead, passa ao Leandro com a preferencia", async () => {
  const { agent, store, sent, notes } = agentSemGoogle([
    tool("get_slots"), say("Olá! Sou a assistente de IA do Leandro. Hoje não consigo ver a agenda dele; qual o melhor dia e período para você?"),
    tool("handoff", { motivo: "agenda_indisponivel", resumo: "Prefere quinta à tarde" }),
  ])
  const r1 = await agent.handleInbound(inb())
  assert.equal(r1.action, "respondeu")
  const conv = store.getConv("15551230077")
  assert.equal(conv.agenda_status, "agenda_indisponivel"); assert.deepEqual(conv.offered_slots, []); assert.equal(conv.booking, null)
  const r2 = await agent.handleInbound(inb({ text: "Quinta de tarde", now: NOW + 60e3 }))
  assert.equal(r2.action, "passado"); assert.equal(store.getConv("15551230077").status, "passado_ao_leandro")
  assert.ok(!sent.some(t => /\b\d{1,2}h\d{0,2}\b|\d\s?[ap]m|\d:\d{2}/i.test(t)), "nenhum horario citado: " + JSON.stringify(sent))
  assert.equal(notes.length, 1); assert.match(notes[0], /agenda_indisponivel/); assert.match(notes[0], /quinta à tarde/i)
  assert.match(notes[0], /wa\.me\/15551230077/)
  assert.ok(!store._events || !JSON.stringify(store._events()).includes("15551230077"), "telefone completo fora do log")
})

test("fallback: sem Google, IA que inventa horario e barrada (nunca chega ao lead)", async () => {
  const { agent, sent, notes } = agentSemGoogle([
    tool("get_slots"),
    say("Sou a assistente de IA do Leandro. Que tal amanhã às 15h?"),
    say("Sou a assistente de IA do Leandro. Que tal quinta às 3pm?"),
  ])
  const r = await agent.handleInbound(inb())
  assert.equal(r.action, "passado"); assert.equal(r.motivo, "resposta_bloqueada")
  assert.ok(!sent.some(t => /15h|3pm/.test(t)), JSON.stringify(sent)); assert.match(notes[0], /horario_nao_oferecido/)
})

test("fallback: sem Google, book_demo com slot inventado e recusado e nao cria nada", async () => {
  const { agent, store, notes } = agentSemGoogle([
    tool("book_demo", { slot_id: "S1" }), say("Sou a assistente de IA do Leandro. Vou pedir para ele te chamar."),
  ])
  await agent.handleInbound(inb())
  const conv = store.getConv("15551230077"); assert.equal(conv.booking, null); assert.equal(conv.status, "ativo"); assert.equal(notes.length, 0)
})

test("erro do Google no meio da conversa (API 500): mesmo fallback, sem horario", async () => {
  const cfg = coreConfig(parseSettings({}), { V247_GOOGLE_CLIENT_ID: "a", V247_GOOGLE_CLIENT_SECRET: "b", V247_GOOGLE_REFRESH_TOKEN: "c" })
  assert.equal(cfg.calendar.mode, "google")
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(500, {})]])
  const store = createMemoryStore(), sent = [], notes = [], q = [tool("get_slots"), say("Sou a assistente de IA do Leandro. Qual o melhor dia e período?")]
  const llm = { async complete() { return q.shift()() } }
  const agent = createAgent({ cfg, store, llm, cal: googleCalendar(cfg.calendar, f), simulated: true, formLeads: () => [], send: async (p, t) => sent.push(t), notifyOwner: async t => notes.push(t) })
  await agent.handleInbound(inb())
  assert.match(store.getConv("15551230077").agenda_status, /^erro_agenda:google_api_500$/)
  assert.ok(!sent.some(t => /\d\s?h|\d:\d\d|[ap]m/i.test(t)))
})

test("agenda (Google mock) ponta a ponta: oferece, lead escolhe, reconfere, cria evento com Meet, avisa o Leandro", async () => {
  const cfg = coreConfig(parseSettings({}), { V247_GOOGLE_CLIENT_ID: "a", V247_GOOGLE_CLIENT_SECRET: "b", V247_GOOGLE_REFRESH_TOKEN: "c" })
  let created = null
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(200, { calendars: { primary: { busy: [] } } })],
    [/events/, init => { created = JSON.parse(init.body); return res(200, { id: "evtX", hangoutLink: "https://meet.google.com/aaa-bbbb-ccc" }) }]])
  const store = createMemoryStore(), sent = [], notes = []
  const q = [tool("get_slots")]
  let offered
  const llm = { async complete({ messages }) {
    const last = messages[messages.length - 1]
    if (last.role === "tool" && last.tool_call_id === "get_slots") { offered = JSON.parse(last.content); return { content: "Sou a assistente de IA do Leandro. Opções (ET): " + offered.slots.map(s => s.label).join(" · ") + ". Qual prefere?", toolCalls: [] } }
    if (last.role === "tool" && last.tool_call_id === "book_demo") return { content: "ok", toolCalls: [] }
    if (messages.some(m => m.role === "assistant") && last.role === "user" && /primeira/.test(last.content)) return { content: "", toolCalls: [{ id: "book_demo", name: "book_demo", args: { slot_id: offered.slots[0].slot_id } }] }
    return q.shift()()
  } }
  const agent = createAgent({ cfg, store, llm, cal: googleCalendar(cfg.calendar, f), simulated: true, formLeads: () => [], send: async (p, t) => sent.push(t), notifyOwner: async t => notes.push(t) })
  await agent.handleInbound(inb())
  assert.equal(offered.available, true); assert.equal(offered.timezone, "ET"); assert.ok(offered.slots.length >= 2)
  const r = await agent.handleInbound(inb({ text: "a primeira", now: NOW + 120e3 }))
  assert.equal(r.action, "agendado")
  assert.equal(Date.parse(created.end.dateTime) - Date.parse(created.start.dateTime), 30 * 60e3); assert.equal(created.start.timeZone, "America/New_York")
  assert.ok(sent.at(-1).includes("https://meet.google.com/aaa-bbbb-ccc") && /ET/.test(sent.at(-1)))
  assert.match(notes[0], /Demo agendada/); assert.match(notes[0], /meet\.google\.com\/aaa-bbbb-ccc/)
})

test("google: 'primary' devolvido com o e-mail como chave (unica agenda) e aceito", async () => {
  const f = fakeFetch([tokenOk, [/freeBusy/, () => res(200, { calendars: { "leandro@exemplo.invalid": { busy: [] } } })]])
  assert.deepEqual(await googleCalendar(gcfg, f).busy(NOW, NOW + 1e6), [])
})
