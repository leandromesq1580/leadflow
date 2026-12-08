// @ts-nocheck — núcleo do agente (JS) portado do serviço isolado; roda via tsx.
"use strict"
const test = require("node:test")
const assert = require("node:assert")
const { decide } = require("../src/lib/vendedor247/core/filter")
const { classify, validateOutgoing, lang } = require("../src/lib/vendedor247/core/policy")
const { pickSlots, zonedToUtc, formatSlot, offerSlots, makeCalendar } = require("../src/lib/vendedor247/core/calendar")
const { samePhone } = require("../src/lib/vendedor247/core/phone")
const { parseSettings, coreConfig } = require("../src/lib/vendedor247/config")

const NOW = Date.parse("2026-12-09T15:00:00Z")
const base = { phone: "15551230001", isOtherFunnel: false, firstInboundText: null, conv: null, formLeads: [], lastOwnerMessageAt: null, now: NOW, denylist: ["17867442126", "18632808696"], formWindowH: 72, pauseHours: 24 }
const d = o => decide({ ...base, ...o })

test("filtro: palavra-chave na 1a mensagem libera", () => {
  const r = d({ firstInboundText: "Olá! Quero uma demo do Vendedor 24/7" })
  assert.equal(r.respond, true); assert.equal(r.eligible, "primeira_mensagem_vendedor247")
})
test("filtro: variantes da palavra-chave", () => {
  for (const t of ["vendedor 24/7", "VENDEDOR24/7", "Vendedor 24x7", "vendedor 24 por 7"]) assert.equal(d({ firstInboundText: t }).respond, true, t)
})
test("filtro: mensagem qualquer de desconhecido NAO libera", () => {
  const r = d({ firstInboundText: "Oi, tudo bem?" }); assert.equal(r.respond, false); assert.equal(r.reason, "sem_criterio_de_entrada")
})
test("filtro: lead/cliente de OUTRO funil nunca, mesmo com palavra-chave", () => {
  const r = d({ isOtherFunnel: true, firstInboundText: "Vendedor 24/7" }); assert.equal(r.respond, false); assert.equal(r.reason, "outro_funil")
})
test("filtro: grupo nunca", () => { assert.equal(d({ isGroup: true, firstInboundText: "Vendedor 24/7" }).respond, false) })
test("filtro: status/lista nunca", () => { assert.equal(d({ isStatus: true }).respond, false); assert.equal(d({ isBroadcast: true }).respond, false) })
test("filtro: numeros da propria empresa (avisos) nunca", () => {
  assert.equal(d({ phone: "18632808696", firstInboundText: "Vendedor 24/7" }).reason, "numero_da_empresa")
  assert.equal(d({ phone: "17867442126" }).respond, false)
})
test("filtro: formulario dentro de 72h libera mesmo sem palavra-chave (nao salvo)", () => {
  const form = [{ nome: "Maria", whatsapp: "+15551230001", empresa: "Clinica Sol", recebido: new Date(NOW - 71 * 3600e3).toISOString() }]
  const r = d({ formLeads: form, firstInboundText: "oi" }); assert.equal(r.respond, true); assert.equal(r.eligible, "formulario_72h"); assert.equal(r.formLead.nome, "Maria")
})
test("filtro: formulario com 73h NAO libera", () => {
  const form = [{ nome: "Maria", whatsapp: "+15551230001", recebido: new Date(NOW - 73 * 3600e3).toISOString() }]
  assert.equal(d({ formLeads: form, firstInboundText: "oi" }).respond, false)
})
test("filtro: formulario com data no futuro/invalida e ignorado", () => {
  assert.equal(d({ formLeads: [{ whatsapp: "15551230001", recebido: new Date(NOW + 3600e3).toISOString() }] }).respond, false)
  assert.equal(d({ formLeads: [{ whatsapp: "15551230001", recebido: "lixo" }] }).respond, false)
})
test("filtro: marcado pelo Leandro libera ate contato salvo", () => {
  const r = d({ isOtherFunnel: true, conv: { marked: true, status: "ativo" } }); assert.equal(r.respond, true); assert.equal(r.eligible, "marcado_pelo_leandro")
})
test("filtro: Leandro digitou -> pausado 24h, depois volta", () => {
  const conv = { status: "ativo", eligible_reason: "formulario_72h", paused_until: NOW + 3600e3 }
  assert.equal(d({ conv, isOtherFunnel: false }).reason, "pausado_leandro_digitou")
  assert.equal(d({ conv: { ...conv, paused_until: NOW - 1 }, isOtherFunnel: false }).respond, true)
})
test("filtro: Leandro respondeu ha < 24h bloqueia", () => {
  assert.equal(d({ lastOwnerMessageAt: NOW - 3 * 3600e3, firstInboundText: "Vendedor 24/7" }).reason, "leandro_respondeu_ha_menos_de_24h")
  assert.equal(d({ lastOwnerMessageAt: NOW - 25 * 3600e3, firstInboundText: "Vendedor 24/7" }).respond, true)
})
test("filtro: parou / passado nunca mais", () => {
  assert.equal(d({ conv: { status: "parou" }, firstInboundText: "Vendedor 24/7" }).respond, false)
  assert.equal(d({ conv: { status: "passado_ao_leandro" } }).respond, false)
})
test("telefone: variantes", () => {
  assert.ok(samePhone("+1 (555) 123-0001", "15551230001")); assert.ok(samePhone("5511987654321", "551187654321"))
  assert.ok(!samePhone("15551230001", "15551230002")); assert.ok(!samePhone("", "15551230001"))
})

test("politica: parar", () => { for (const t of ["parar", "Stop", "SAIR", "não quero mais receber mensagem", "please stop texting me", "no me escriban más"]) assert.equal(classify(t).action, "stop", t) })
test("politica: 'parar' no meio de frase normal NAO e stop", () => { assert.notEqual(classify("quero parar de perder lead").action, "stop") })
test("politica: humano/juridico/irritado", () => {
  assert.equal(classify("quero falar com uma pessoa").action, "handoff"); assert.equal(classify("tem contrato de fidelidade?").motivo, "juridico_ou_contrato")
  assert.equal(classify("isso é golpe").motivo, "irritado")
})
test("politica: preco 1a vez padrao, 2a vez passa", () => {
  assert.equal(classify("quanto custa?").action, "price"); assert.equal(classify("e o valor então?", { priceAsks: 1 }).action, "handoff")
})
test("politica: audio sem texto", () => { assert.equal(classify("", { type: "ptt" }).action, "media") })
test("politica: saida — preco, link, garantia, numero inventado bloqueados", () => {
  const bad = ["Custa $500 por mês.", "Acesse https://x.com/y", "Garantimos resultado.", "Já trouxemos 300 leads para clientes.", "Oi! Tudo bem?\na\nb\nc"]
  for (const t of bad) assert.equal(validateOutgoing(t, {}).ok, false, t)
  assert.equal(validateOutgoing("O agente trouxe 165 leads em 30 dias numa operação de seguros.", {}).ok, true)
  assert.equal(validateOutgoing("Quantos leads por mês vocês recebem hoje?", {}).ok, true)
})
test("politica: 1a mensagem precisa dizer que e IA", () => {
  assert.equal(validateOutgoing("Oi Maria! Aqui é a assistente do Leandro.", { first: true }).ok, false)
  assert.equal(validateOutgoing("Oi Maria! Sou a assistente de IA do Leandro.", { first: true }).ok, true)
})
test("politica: idioma", () => {
  assert.equal(lang("hola quiero información sobre el servicio"), "es"); assert.equal(lang("hi I am interested in more information"), "en"); assert.equal(lang("oi, quero saber mais sobre o vendedor"), "pt")
})

test("agenda: fuso ET e horario de verao", () => {
  assert.equal(new Date(zonedToUtc(2026, 12, 9, 10, 0)).toISOString(), "2026-12-09T15:00:00.000Z")
  assert.equal(new Date(zonedToUtc(2026, 7, 9, 10, 0)).toISOString(), "2026-07-09T14:00:00.000Z")
  assert.equal(formatSlot(Date.parse("2026-12-09T19:00:00Z"), "pt"), "Qua 09/12, 14h00 ET")
  assert.equal(formatSlot(Date.parse("2026-12-09T19:00:00Z"), "en"), "Wed 12/09, 2:00 PM ET")
})
const cfg = coreConfig(parseSettings({}), {}).calendar
test("agenda: nunca oferece horario ocupado, fim de semana ou fora do expediente", () => {
  const busy = [{ start: zonedToUtc(2026, 12, 9, 12, 0), end: zonedToUtc(2026, 12, 9, 15, 0) }]
  const slots = pickSlots({ now: NOW, busy, cfg })
  assert.ok(slots.length >= 2 && slots.length <= 3)
  for (const s of slots) {
    assert.ok(s.start >= NOW + cfg.minNoticeH * 3600e3, "antecedencia")
    assert.ok(!busy.some(b => s.start < b.end + 15 * 60e3 && s.end > b.start - 15 * 60e3), "livre com buffer")
    const p = require("../src/lib/vendedor247/core/calendar").zoneParts(s.start); assert.ok(p.h >= 10 && p.h < 17); assert.ok(p.wd !== "Sat" && p.wd !== "Sun")
  }
})
test("agenda: sexta a noite so oferece segunda em diante", () => {
  const fri = Date.parse("2026-12-11T23:00:00Z") // sex 18h ET
  const slots = pickSlots({ now: fri, busy: [], cfg })
  for (const s of slots) assert.ok(["Mon", "Tue", "Wed", "Thu", "Fri"].includes(require("../src/lib/vendedor247/core/calendar").zoneParts(s.start).wd) && s.start > fri)
})
test("agenda: sem credencial Google = indisponivel, nao inventa", async () => {
  const cal = makeCalendar({ mode: "unavailable" }); const r = await offerSlots(cal, cfg, NOW)
  assert.equal(r.ok, false); assert.equal(r.reason, "agenda_indisponivel")
})
test("agenda: agenda lotada = sem horario", async () => {
  const cal = { kind: "simulada", busy: async () => [{ start: NOW - 1e6, end: NOW + 30 * 86400e3 }] }
  assert.equal((await offerSlots(cal, cfg, NOW)).reason, "sem_horario_livre")
})
test("config: modo teste e o padrao; live so com V247_MODE=live", () => {
  assert.equal(parseSettings({}).mode, "test"); assert.equal(parseSettings({ mode: "LIVE" }).mode, "test"); assert.equal(parseSettings({ mode: "live" }).mode, "live"); assert.equal(parseSettings({}).enabled, false); assert.equal(parseSettings({ enabled: true }).enabled, true)
})

// ---- classifyContact: a origem é lida do JID bruto, antes de virar só dígitos ----
const { classifyContact } = require("../src/lib/vendedor247/core/phone")
test("classifyContact: grupo, lista, status, canal e número impossível", () => {
  for (const g of ["120363025551234567@g.us", "5511999999999-1600000000@g.us", "120363025551234567", "5511999999999-1600000000"]) assert.equal(classifyContact(g).isGroup, true, g)
  for (const b of ["status@broadcast", "1555123@broadcast", "123456@newsletter"]) assert.equal(classifyContact(b).isBroadcast, true, b)
  for (const ok of ["15551230001", "15551230001@c.us", "+1 (555) 123-0001", "5511987654321"]) { const c = classifyContact(ok); assert.equal(c.isGroup || c.isBroadcast || !c.valid, false, ok) }
  assert.equal(classifyContact("").valid, false); assert.equal(classifyContact(null).valid, false)
})
