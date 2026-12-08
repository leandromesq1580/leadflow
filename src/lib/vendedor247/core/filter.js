"use strict"
// FILTRO DE ENTRADA — roda ANTES de qualquer chamada de IA. Funcao pura: sem rede, sem relogio global.
// Especificacao: Agente-WhatsApp-Vendedor247-ESPEC.md, secao 1.
const { samePhone } = require("./phone")

const KEYWORD_RE = /vendedor\s*24\s*(?:\/|x|por)\s*7/i
const hasKeyword = text => KEYWORD_RE.test(String(text || ""))

function findFormLead(phone, leads, now, windowH) {
  const limit = now - windowH * 3600e3
  let best = null
  for (const l of leads || []) {
    if (!samePhone(l.whatsapp, phone)) continue
    const t = Date.parse(l.recebido)
    if (!Number.isFinite(t) || t < limit || t > now + 5 * 60e3) continue
    if (!best || t > Date.parse(best.recebido)) best = l
  }
  return best
}

/**
 * ctx = { phone, isGroup, isBroadcast, isStatus,
 *   isOtherFunnel: true se o numero ja e lead de OUTRO funil (seguro etc.) -> nunca atende,
 *   firstInboundText: texto da 1a mensagem da conversa (null se nao se sabe),
 *   conv: estado salvo | null, formLeads[], lastOwnerMessageAt: ms|null, now: ms,
 *   denylist[], formWindowH, pauseHours }
 * -> { respond, reason, eligible?, formLead? }   Bloqueios primeiro, elegibilidade depois.
 */
function decide(ctx) {
  const now = ctx.now
  if (ctx.isGroup) return { respond: false, reason: "grupo" }
  if (ctx.isBroadcast || ctx.isStatus) return { respond: false, reason: "status_ou_lista" }
  if ((ctx.denylist || []).some(n => samePhone(n, ctx.phone))) return { respond: false, reason: "numero_da_empresa" }
  const conv = ctx.conv
  if (conv && conv.status === "parou") return { respond: false, reason: "pediu_para_parar" }
  if (conv && conv.status === "passado_ao_leandro") return { respond: false, reason: "ja_passado_ao_leandro" }
  const marked = !!(conv && conv.marked)
  // Pausa por digitacao do Leandro vale sempre (marcar "#agente" limpa a pausa antiga; digitar depois pausa de novo).
  if (conv && conv.paused_until && conv.paused_until > now) return { respond: false, reason: "pausado_leandro_digitou" }
  // A regra de 24 h olha o historico do chat; conversa marcada ignora o historico (a propria marca e mensagem do dono).
  if (!marked && ctx.lastOwnerMessageAt && now - ctx.lastOwnerMessageAt < (ctx.pauseHours || 24) * 3600e3) {
    return { respond: false, reason: "leandro_respondeu_ha_menos_de_24h" }
  }
  // Lead/cliente de OUTRO funil: nunca. Unica excecao: o Leandro marcou ESTA conversa de proposito.
  // (No LeadFlow nao existe "contato salvo": so entra por formulario <=72h, palavra-chave na 1a mensagem ou #agente.)
  if (!marked && ctx.isOtherFunnel) return { respond: false, reason: "outro_funil" }
  if (marked) return { respond: true, reason: "ok", eligible: "marcado_pelo_leandro" }
  if (conv && conv.eligible_reason) return { respond: true, reason: "ok", eligible: conv.eligible_reason }
  const form = findFormLead(ctx.phone, ctx.formLeads, now, ctx.formWindowH || 72)
  if (form) return { respond: true, reason: "ok", eligible: "formulario_72h", formLead: form }
  if (ctx.firstInboundText != null && hasKeyword(ctx.firstInboundText)) {
    return { respond: true, reason: "ok", eligible: "primeira_mensagem_vendedor247" }
  }
  return { respond: false, reason: "sem_criterio_de_entrada" }
}

module.exports = { decide, hasKeyword, findFormLead, KEYWORD_RE }
