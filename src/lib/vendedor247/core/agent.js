"use strict"
import { decide } from "./filter"
import { classify, validateOutgoing, lang as detectLang, T, L } from "./policy"
import { SYSTEM_PROMPT, TimeBudgetError, isTimeBudget } from "./llm"
import { chosenSlot, rejectsSlot } from "./choice"
import { offerSlots, formatSlot, zoneParts } from "./calendar"
import { bookedNotice, handoffNotice, confirmationText, reminderText, chatLink } from "./notify"

const TIME_RE = /\b\d{1,2}\s?(?:h\d{0,2}|:\d{2}\s?(?:am|pm)?|\s?(?:am|pm))\b/gi
const norm = s => s.toLowerCase().replace(/\s+/g, "")
function slotTimeTokens(slots) {
  const set = new Set()
  for (const s of slots || []) for (const l of ["pt", "en"]) for (const m of formatSlot(s.start, l).match(TIME_RE) || []) set.add(norm(m))
  return set
}
function unofferedTime(text, slots) {
  const found = (String(text).match(TIME_RE) || []).map(norm)
  if (!found.length) return false
  if (!slots || !slots.length) return true
  const ok = slotTimeTokens(slots)
  return found.some(t => !ok.has(t))
}

const HOUR = 3600e3
const MIN_STEP_MS = 4000 // menos que isso de prazo: nao inicia nova chamada ao modelo (o turno volta para a fila)
const EMAIL_RE = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/
const RESCHEDULE_RE = /(remarc|reagend|cancel|mudar|trocar|outro (dia|hor)|reschedul|change|move|postpone|cambiar|otro (d[ií]a|horario))/i
const ACK_RE = /^(muito |thanks |thank you |many )?(obrigad[oa]|valeu|thanks?|thank you|gracias|muchas gracias|ok|okay|beleza|blz|perfeito|combinado|show|great|perfect|top|certo|ta bom|tudo bem|sounds good|got it|entendido|genial|vale|dale|sim|yes|si)( (obrigad[oa]|thanks?|you|gracias))?$/
const strip = x => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
/**
 * Depois de agendar: mensagem so de e-mail / agradecimento / "ok" nao pede nada ao Leandro. Devolve { email } ou null.
 * Qualquer pergunta, pedido de remarcar/cancelar ou texto maior segue para o modelo (que passa ao Leandro se preciso).
 */
function bookedAck(text) {
  const t = String(text || "").trim()
  if (!t || t.includes("?") || t.length > 160) return null
  const email = (t.match(EMAIL_RE) || [])[0] || null
  const rest = strip(t.replace(EMAIL_RE, " ")).replace(/[^a-z\s]/g, " ").trim()
  const words = rest.split(/\s+/).filter(Boolean)
  if (RESCHEDULE_RE.test(rest)) return null
  if (email) return words.length <= 6 ? { email } : null
  return words.length >= 1 && words.length <= 4 && ACK_RE.test(words.join(" ")) ? { email: null } : null
}
const leadTextOf = conv => conv.messages.filter(m => m.role === "lead").map(m => m.text).join("\n")
const LANG_NAME = { pt: "português", en: "English", es: "español" }
const problemsHint = (problems, l) => (problems.includes("idioma_errado") ? `, no idioma do lead (${LANG_NAME[l]})` : "")

/**
 * deps = { cfg, store, llm, cal, send(phone,text,meta), notifyOwner(text), formLeads(): [], simulated?: bool }
 * msg  = { phone, name?, text, type?, isGroup?, isBroadcast?, isStatus?, isOtherFunnel?, firstInboundText, lastOwnerMessageAt?, now }
 */
function createAgent(deps) {
  const { cfg, store, llm, cal } = deps
  const sim = !!deps.simulated

  function newConv(msg, d) {
    return {
      phone: String(msg.phone).replace(/\D/g, ""), name: d.formLead?.nome || msg.name || "", company: d.formLead?.empresa || "",
      status: "ativo", eligible_reason: d.eligible, marked: d.eligible === "marcado_pelo_leandro", lang: null,
      created_at: msg.now, messages: [], notes: {}, offered_slots: [], booking: null, price_asks: 0,
      followups_sent: 0, reminders_sent: [], agent_sent_at: [], paused_until: null,
    }
  }
  const rec = (conv, role, text, now) => conv.messages.push({ role, text, t: now })

  async function say(conv, text, now, meta = {}) {
    rec(conv, "agent", text, now)
    if (!String(meta.tipo || "").startsWith("followup")) conv.anchor_at = now
    conv.agent_sent_at = [...(conv.agent_sent_at || []).filter(t => now - t < HOUR), now]
    await deps.send(conv.phone, text, { ...meta, conv_status: conv.status })
    store.event("agente_enviou", { phone: conv.phone, len: text.length, ...meta })
  }
  async function handoff(conv, now, motivo, resumo, { tellLead = true } = {}) {
    if (tellLead) await say(conv, T.handoff[L(conv.lang)], now, { tipo: "passagem" })
    conv.status = "passado_ao_leandro"; conv.handoff = { motivo, resumo: resumo || "", t: now }
    await deps.notifyOwner(handoffNotice(conv, motivo, resumo, sim))
    store.event("passado_ao_leandro", { phone: conv.phone, motivo })
  }

  async function runTool(conv, call, now) {
    const a = call.args || {}
    if (call.name === "update_notes") {
      for (const k of ["nome", "empresa", "cidade_estado", "faz_anuncio", "leads_mes", "trava"]) if (typeof a[k] === "string" && a[k].trim()) conv.notes[k] = a[k].trim().slice(0, 200)
      return { ok: true }
    }
    if (call.name === "get_slots") {
      // O modelo costuma chamar get_slots de novo depois que o lead escolheu. Se o horario escolhido pelo LEAD ainda esta
      // livre e no futuro, a oferta anterior e mantida como esta (ids e escolha intactos); senao, nova oferta e escolha anulada.
      const prev = (conv.offered_slots || []).find(s => s.id === conv.chosen_slot_id)
      if (prev && prev.start > now && cal.kind !== "unavailable") {
        let livre = false
        try { livre = !(await cal.busy(prev.start - 1, prev.end + 1)).length } catch { livre = false }
        if (livre) return { available: true, timezone: "ET", slots: conv.offered_slots.map(s => ({ slot_id: s.id, label: formatSlot(s.start, L(conv.lang)) })) }
      }
      const r = await offerSlots(cal, cfg.calendar, now)
      if (!r.ok) { conv.agenda_status = r.reason; return { available: false, reason: r.reason, instruction: "Não cite horários. Pergunte o melhor dia e período; depois chame handoff com motivo agenda_indisponivel." } }
      conv.offered_slots = r.slots.map((s, i) => ({ id: "S" + (i + 1), ...s }))
      conv.chosen_slot_id = null // horario escolhido nao esta mais livre: o lead precisa escolher de novo
      const l = L(conv.lang)
      return { available: true, timezone: "ET", slots: conv.offered_slots.map(s => ({ slot_id: s.id, label: formatSlot(s.start, l) })) }
    }
    if (call.name === "book_demo") {
      if (conv.booking) return { ok: false, error: "ja_agendado" }
      // Modelos menores mandam "1" ou "s1" em vez de "S1": aceita so esse formato (id = "S" + posicao oferecida).
      const wanted = /^s?\s*(\d)$/i.test(String(a.slot_id ?? "").trim()) ? "S" + String(a.slot_id).replace(/\D/g, "") : a.slot_id
      const slot = (conv.offered_slots || []).find(s => s.id === wanted)
      if (!slot) return { ok: false, error: "slot_nao_foi_oferecido: chame get_slots" }
      // Trava em codigo: so agenda o horario que o PROPRIO LEAD escolheu em mensagem dele (conv.chosen_slot_id e
      // preenchido por chosenSlot() a partir do texto do lead, nunca pelo modelo). Sem escolha = nada e criado.
      if (conv.chosen_slot_id !== slot.id) {
        const motivo = conv.chosen_slot_id ? "slot_diferente_do_escolhido" : "lead_nao_escolheu_horario"
        store.event("book_demo_recusado", { phone: conv.phone, motivo })
        return conv.chosen_slot_id
          ? { ok: false, error: motivo, slot_id_escolhido_pelo_lead: conv.chosen_slot_id }
          : { ok: false, error: motivo, instruction: "O lead ainda não escolheu um horário. Não agende. Peça que ele escolha um dos horários oferecidos." }
      }
      try {
        const clash = await cal.busy(slot.start - 1, slot.end + 1)
        if (clash.length) { conv.offered_slots = []; return { ok: false, error: "horario_ficou_ocupado: chame get_slots de novo" } }
        const n = conv.notes
        const ev = await cal.create({
          start: slot.start, end: slot.end, requestId: `v247-${conv.phone}-${slot.start}`,
          summary: `Demo Vendedor 24/7 — ${n.nome || conv.name || "Lead"}${n.empresa || conv.company ? " (" + (n.empresa || conv.company) + ")" : ""}`,
          description: `Agendado pelo agente de WhatsApp.\nTelefone: +${conv.phone}\nFaz anúncio: ${n.faz_anuncio || "-"} · Leads/mês: ${n.leads_mes || "-"} · Trava: ${n.trava || "-"}`,
          attendeeEmail: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a.email || "") ? a.email : undefined,
        })
        conv.booking = { start: slot.start, end: slot.end, meetLink: ev.meetLink, eventId: ev.eventId, calendar: cal.kind }
        return { ok: true, booked: true }
      } catch (e) { return { ok: false, error: "falha_ao_criar_evento: " + e.message } }
    }
    if (call.name === "handoff") { conv.pending_handoff = { motivo: String(a.motivo || "pedido_do_modelo").slice(0, 80), resumo: String(a.resumo || "").slice(0, 300) }; return { ok: true } }
    return { ok: false, error: "ferramenta_desconhecida" }
  }

  function llmMessages(conv) {
    return conv.messages.filter(m => m.role !== "owner").slice(-24).map(m => ({ role: m.role === "lead" ? "user" : "assistant", content: m.text }))
  }
  function contextBlock(conv, now) {
    const p = zoneParts(now)
    return `\n\nContexto (dado do sistema):\n- Lead: ${conv.name || "nome desconhecido"}${conv.company ? ", empresa " + conv.company : ""}\n- Idioma do lead: ${({ en: "English", es: "español", pt: "português" })[conv.lang] || "português"} (responda nesse idioma)\n- Agora: ${p.mo}/${p.d} ${p.h}:${String(p.mi).padStart(2, "0")} ET\n- Primeira resposta: ${conv.messages.filter(m => m.role === "agent").length === 0 ? "sim (identifique-se como assistente de IA)" : "não"}\n- Demo já agendada: ${conv.booking ? "sim" : "não"}${conv.booking ? " (se pedir remarcar/cancelar ou perguntar algo que você não pode responder, chame handoff; se só agradecer, confirmar ou mandar e-mail, agradeça em 1 linha e encerre, SEM handoff)" : ""}\n- Anotações: ${JSON.stringify(conv.notes)}`
  }

  async function llmTurn(conv, now) {
    const first = conv.messages.filter(m => m.role === "agent").length === 0
    const messages = llmMessages(conv)
    let corrections = 0, carry = ""
    const expectedLang = L(conv.lang)
    const leadText = leadTextOf(conv)
    for (let step = 0; step < 6; step++) {
      const deadline = typeof deps.deadline === "function" ? deps.deadline() : deps.deadline
      if (Number.isFinite(deadline) && (deps.clock || Date.now)() + MIN_STEP_MS > deadline) throw new TimeBudgetError("turno")
      const out = await llm.complete({ system: SYSTEM_PROMPT + contextBlock(conv, now), messages, deadline })
      if (out.toolCalls.length) {
        messages.push({ role: "assistant", content: out.content || null, tool_calls: out.toolCalls.map(c => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) })
        let failed = false
        for (const c of out.toolCalls) {
          const res = await runTool(conv, c, now)
          if (res.ok === false) failed = true
          store.event("ferramenta", { phone: conv.phone, nome: c.name, ok: res.ok ?? res.available })
          messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(res) })
        }
        if (conv.booking && !conv.booking_notified) return { booked: true }
        if (conv.pending_handoff) return { handoff: conv.pending_handoff, text: out.content }
        // Texto escrito JUNTO da ferramenta nao se perde: vira reserva, usada so se a resposta final vier vazia
        // (nunca duplica). Se alguma ferramenta falhou, o texto pode descrever uma acao que nao aconteceu: descarta.
        const t = (out.content || "").trim()
        carry = t && !failed ? t : ""
        continue
      }
      const text = (out.content || "").trim() || carry
      carry = ""
      const v = validateOutgoing(text, { first, expectedLang, leadText })
      if (!v.ok || unofferedTime(text, conv.offered_slots)) {
        if (unofferedTime(text, conv.offered_slots)) v.problems.push("horario_nao_oferecido")
        store.event("resposta_bloqueada", { phone: conv.phone, problems: v.problems })
        if (corrections++ >= 1) return { blocked: v.problems }
        messages.push({ role: "assistant", content: text })
        messages.push({ role: "user", content: `[sistema] Resposta recusada (${v.problems.join(", ")}). Reescreva em até 3 linhas${problemsHint(v.problems, expectedLang)}, sem preço, sem links, sem garantia, só horários vindos de get_slots${first ? ", identificando-se como assistente de IA" : ""}.` })
        continue
      }
      return { text }
    }
    return { blocked: ["loop_de_ferramentas"] }
  }

  async function handleInbound(msg) {
    const now = msg.now ?? Date.now()
    const phone = String(msg.phone).replace(/\D/g, "")
    let conv = store.getConv(phone)
    const d = decide({
      phone, isGroup: msg.isGroup, isBroadcast: msg.isBroadcast, isStatus: msg.isStatus, isOtherFunnel: !!msg.isOtherFunnel,
      firstInboundText: msg.firstInboundText, conv, formLeads: deps.formLeads(), lastOwnerMessageAt: msg.lastOwnerMessageAt ?? null,
      now, denylist: cfg.denylist, formWindowH: cfg.formLeadsWindowH, pauseHours: cfg.pauseHours,
    })
    if (!d.respond) {
      store.ignored(phone, d.reason, now)
      // Lead que pediu parar / ja passado: nao grava texto novo alem do que ja existe.
      return { action: "ignorado", reason: d.reason }
    }
    if (!conv) conv = newConv(msg, d)
    if (!conv.eligible_reason) conv.eligible_reason = d.eligible
    if (!conv.name && msg.name) conv.name = msg.name
    const text = String(msg.text || "").trim()
    rec(conv, "lead", text || `[${msg.type || "midia"}]`, now)
    conv.last_lead_at = now
    const l = detectLang(text, conv.lang); if (l) conv.lang = l; else conv.lang = conv.lang || "pt"
    if (conv.offered_slots?.length && !conv.booking) {
      // Escolha do horario: so o texto do lead conta. Mensagem que nega ("nao", "nenhum") desfaz a escolha anterior.
      const pick = chosenSlot(text, conv.offered_slots)
      if (pick) conv.chosen_slot_id = pick.id
      else if (rejectsSlot(text)) conv.chosen_slot_id = null
    }
    if (conv.status === "sem_resposta") conv.status = "ativo"
    const done = r => { store.saveConv(conv); return r }

    if (conv.messages.filter(m => m.role === "lead").length > cfg.maxLeadMsgsPerConv) {
      await handoff(conv, now, "conversa_longa_demais", "", { tellLead: true }); return done({ action: "passado", motivo: "conversa_longa_demais" })
    }
    if ((conv.agent_sent_at || []).filter(t => now - t < HOUR).length >= cfg.maxAgentMsgsPerHour) {
      await handoff(conv, now, "limite_de_mensagens_por_hora", "", { tellLead: false }); return done({ action: "passado", motivo: "limite_por_hora" })
    }

    const c = classify(text, { priceAsks: conv.price_asks, type: msg.type })
    if (c.action === "stop") {
      await say(conv, T.stop[L(conv.lang)], now, { tipo: "parar" })
      conv.status = "parou"; store.event("parou", { phone }); return done({ action: "parou" })
    }
    if (c.action === "handoff") { await handoff(conv, now, c.motivo, ""); return done({ action: "passado", motivo: c.motivo }) }
    if (c.action === "price") { conv.price_asks++; await say(conv, T.price[L(conv.lang)], now, { tipo: "preco_padrao" }); return done({ action: "resposta_padrao", tipo: "preco" }) }
    if (c.action === "media") { await say(conv, T.media[L(conv.lang)], now, { tipo: "midia" }); return done({ action: "resposta_padrao", tipo: "midia" }) }

    if (conv.booking) {
      const ack = bookedAck(text)
      if (ack) {
        if (ack.email && !conv.notes.email) {
          conv.notes.email = ack.email.slice(0, 120)
          await deps.notifyOwner(`${sim ? "[SIMULADO] " : ""}E-mail de ${conv.notes.nome || conv.name || "Lead sem nome"} (demo ${formatSlot(conv.booking.start, "pt")}): ${conv.notes.email}\nConversa: ${chatLink(conv.phone)}`)
        }
        if (!conv.booked_ack_sent) { conv.booked_ack_sent = true; await say(conv, T.bookedThanks[L(conv.lang)], now, { tipo: "agradecimento_pos_agenda" }) }
        store.event("ack_pos_agendamento", { phone, email: !!ack.email })
        return done({ action: "resposta_padrao", tipo: "pos_agendamento" })
      }
    }

    let r
    try { r = await llmTurn(conv, now) }
    catch (e) {
      if (isTimeBudget(e)) throw e // sem tempo: nada foi enviado nem gravado; quem chamou devolve a mensagem para a fila
      store.event("erro_ia", { phone, erro: e.message })
      await handoff(conv, now, "ia_indisponivel", "A IA falhou (" + e.message + "); responda você.", { tellLead: false })
      return done({ action: "passado", motivo: "ia_indisponivel" })
    }
    if (r.booked) {
      conv.status = "agendado"; conv.booking_notified = true
      await say(conv, confirmationText(conv.booking, L(conv.lang)), now, { tipo: "confirmacao_demo" })
      await deps.notifyOwner(bookedNotice(conv, conv.booking, sim || conv.booking.calendar === "simulada"))
      store.event("demo_agendada", { phone, calendario: conv.booking.calendar })
      return done({ action: "agendado" })
    }
    if (r.handoff) {
      const textOk = r.text && validateOutgoing(r.text, { expectedLang: L(conv.lang), leadText: leadTextOf(conv) }).ok && !unofferedTime(r.text, conv.offered_slots)
      if (textOk) await say(conv, r.text, now, { tipo: "msg_antes_da_passagem" })
      await handoff(conv, now, r.handoff.motivo, r.handoff.resumo, { tellLead: !textOk })
      return done({ action: "passado", motivo: r.handoff.motivo })
    }
    if (r.blocked) {
      await handoff(conv, now, "resposta_da_ia_bloqueada", r.blocked.join(","), { tellLead: true })
      return done({ action: "passado", motivo: "resposta_bloqueada" })
    }
    await say(conv, r.text, now, { tipo: "ia" })
    return done({ action: "respondeu" })
  }

  /** Follow-ups (2 h e 24 h), lembretes (24 h e 1 h antes) e encerramento. Chamado a cada minuto. */
  async function tick(now = Date.now()) {
    const out = []
    const p = zoneParts(now)
    const quiet = p.h < 9 || p.h >= 20 // nao escreve de madrugada (ET)
    for (const conv of store.listConvs()) {
      if (deps.shouldStop && deps.shouldStop()) { out.push({ phone: "", action: "adiado_por_tempo" }); break } // o resto fica para o proximo minuto
      const l = L(conv.lang)
      if (conv.status === "ativo") {
        const lastAgent = [...conv.messages].reverse().find(m => m.role === "agent")
        const lastAny = conv.messages[conv.messages.length - 1]
        if (!lastAgent || lastAny.role !== "agent") continue
        const n = conv.followups_sent || 0
        if (n >= cfg.followupAfterH.length) {
          if (now - conv.last_followup_at > 12 * HOUR) { conv.status = "sem_resposta"; store.saveConv(conv); store.event("sem_resposta", { phone: conv.phone }); out.push({ phone: conv.phone, action: "sem_resposta" }) }
          continue
        }
        if (!quiet && now - (conv.anchor_at || lastAgent.t) >= cfg.followupAfterH[n] * HOUR) {
          const t = n === 0 ? T.followup1[l] : T.followup2[l]
          conv.followups_sent = n + 1; conv.last_followup_at = now
          await say(conv, t, now, { tipo: "followup_" + (n + 1) }); store.saveConv(conv)
          out.push({ phone: conv.phone, action: "followup_" + (n + 1) })
        }
      } else if (conv.status === "agendado" && conv.booking) {
        const until = conv.booking.start - now
        for (const [key, kind, lo, hi] of [["d24", "d24", 20 * HOUR, 25 * HOUR], ["h1", "h1", 0.5 * HOUR, 1.5 * HOUR]]) {
          if (until > lo && until <= hi && !(conv.reminders_sent || []).includes(key)) {
            conv.reminders_sent = [...(conv.reminders_sent || []), key]
            await say(conv, reminderText(conv, conv.booking, kind, l), now, { tipo: "lembrete_" + key }); store.saveConv(conv)
            out.push({ phone: conv.phone, action: "lembrete_" + key })
          }
        }
      }
    }
    return out
  }

  /** Leandro digitou na conversa -> pausa 24 h. */
  function ownerTyped(phone, now = Date.now()) {
    const conv = store.getConv(phone)
    if (!conv) { store.event("dono_digitou_sem_conversa", { phone: String(phone).replace(/\D/g, "").slice(-4) }); return false }
    conv.paused_until = now + cfg.pauseHours * HOUR; rec(conv, "owner", "[Leandro digitou]", now)
    store.saveConv(conv); store.event("pausado_leandro_digitou", { phone: conv.phone }); return true
  }

  /** "#agente" do Leandro: marca ESTA conversa (vale ate contato salvo), limpa pausa e status de parada de pausa. */
  function mark(phone, now = Date.now()) {
    const p = String(phone).replace(/\D/g, "")
    let conv = store.getConv(p)
    if (!conv) conv = { phone: p, name: "", company: "", status: "ativo", eligible_reason: "marcado_pelo_leandro", lang: null, created_at: now, messages: [], notes: {}, offered_slots: [], booking: null, price_asks: 0, followups_sent: 0, reminders_sent: [], agent_sent_at: [], paused_until: null }
    if (conv.status === "parou") return { ok: false, reason: "lead_pediu_para_parar" }
    conv.marked = true; conv.paused_until = null
    if (conv.status === "passado_ao_leandro" || conv.status === "sem_resposta") conv.status = "ativo"
    store.saveConv(conv); store.event("marcado_pelo_leandro", { phone: p.slice(-4) }); return { ok: true }
  }

  return { handleInbound, tick, ownerTyped, mark }
}
export { createAgent, unofferedTime }
