"use strict"
// Aviso ao Leandro (especificacao, secao 4).
const { formatSlot } = require("./calendar")
const { digits } = require("./phone")

const chatLink = phone => `https://wa.me/${digits(phone)}`
const val = (x, d = "não informado") => (x && String(x).trim()) || d

function bookedNotice(conv, booking, simulated = false) {
  const n = conv.notes || {}
  const who = val(n.nome || conv.name, "Lead sem nome")
  const company = n.empresa || conv.company
  const place = n.cidade_estado ? ` (${n.cidade_estado})` : ""
  return [
    `${simulated ? "[SIMULADO] " : ""}Demo agendada: ${who}${company ? " — " + company : ""}${place}`,
    `${formatSlot(booking.start, "pt")} · Meet: ${booking.meetLink}`,
    `Faz anúncio? ${val(n.faz_anuncio)}${n.leads_mes ? ", ~" + n.leads_mes + " leads/mês" : ""} · Trava: ${val(n.trava)}`,
    `Conversa: ${chatLink(conv.phone)}`,
  ].join("\n")
}

function handoffNotice(conv, motivo, resumo, simulated = false) {
  const n = conv.notes || {}
  const last = [...conv.messages].reverse().find(m => m.role === "lead")
  return [
    `${simulated ? "[SIMULADO] " : ""}Passei para você: ${val(n.nome || conv.name, "Lead sem nome")}${conv.company || n.empresa ? " — " + (n.empresa || conv.company) : ""}`,
    `Motivo: ${motivo}${resumo ? " · " + resumo : ""}`,
    last ? `Última mensagem dele(a): "${String(last.text).slice(0, 160)}"` : "",
    `Conversa: ${chatLink(conv.phone)}`,
  ].filter(Boolean).join("\n")
}

function reminderText(conv, booking, kind, lang) {
  const when = formatSlot(booking.start, lang)
  const tx = {
    pt: { d24: `Lembrete: sua demo do Vendedor 24/7 com o Leandro é amanhã, ${when}. Link: ${booking.meetLink}`, h1: `Daqui a 1 hora: demo com o Leandro, ${when}. Link: ${booking.meetLink}` },
    en: { d24: `Reminder: your Vendedor 24/7 demo with Leandro is tomorrow, ${when}. Link: ${booking.meetLink}`, h1: `In 1 hour: demo with Leandro, ${when}. Link: ${booking.meetLink}` },
    es: { d24: `Recordatorio: su demo de Vendedor 24/7 con Leandro es mañana, ${when}. Enlace: ${booking.meetLink}`, h1: `En 1 hora: demo con Leandro, ${when}. Enlace: ${booking.meetLink}` },
  }
  return tx[lang][kind]
}

function confirmationText(booking, lang) {
  const when = formatSlot(booking.start, lang)
  return {
    pt: `Demo confirmada: ${when} (30 min). Link do Meet: ${booking.meetLink}\nNa demo você vê como o funil completo funciona na prática.`,
    en: `Demo confirmed: ${when} (30 min). Meet link: ${booking.meetLink}\nIn the demo you'll see how the full funnel works in practice.`,
    es: `Demo confirmada: ${when} (30 min). Enlace de Meet: ${booking.meetLink}\nEn la demo verá cómo funciona el embudo completo en la práctica.`,
  }[lang]
}
module.exports = { bookedNotice, handoffNotice, reminderText, confirmationText, chatLink }
