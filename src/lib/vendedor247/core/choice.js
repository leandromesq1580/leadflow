"use strict"
// Escolha explicita de horario pelo lead. DETERMINISTICO: so o texto do lead conta, nunca o que o modelo diz que ele escolheu.
// Devolve o slot escolhido ou null. Na duvida (varios horarios batem, nenhum bate, negacao, pergunta, texto longo) = null.
import { zoneParts } from "./calendar"

const strip = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")

const WEEKDAY = {
  Mon: /\b(segunda( feira)?|seg|monday|mon|lunes)\b/, Tue: /\b(terca( feira)?|tuesday|tue|tues|martes)\b/,
  Wed: /\b(quarta( feira)?|qua|wednesday|wed|miercoles)\b/, Thu: /\b(quinta( feira)?|qui|thursday|thu|thur|thurs|jueves)\b/,
  Fri: /\b(sexta( feira)?|sex|friday|fri|viernes)\b/,
}
const NEGATION = /\b(nao|no|nenhum|nenhuma|none|nope|ninguno|ninguna|cannot|can t|cant|nunca|never)\b/
const AFFIRM = /^\s*(sim|pode( ser)?|ok|okay|yes|yeah|yep|sure|claro|perfeito|perfect|fechado|combinado|si|vale|dale|bueno|confirmo|confirmado|confirmed|beleza|show|ta bom|esta bom|great|sounds good|works for me|that works)\b[\s.!]*$/
const ORDINALS = [
  [0, /\b(primeir[oa]|first|1st|primer[oa]?|1[ao]|opcao 1|option 1|opcion 1|numero 1|number 1)\b|^\s*#?1\s*[.!]?\s*$/],
  [1, /\b(segundo|segunda opcao|segunda horario|second|2nd|2[ao]|opcao 2|option 2|opcion 2|numero 2|number 2)\b|^\s*#?2\s*[.!]?\s*$/],
  [2, /\b(terceir[oa]|third|3rd|tercer[oa]?|3[ao]|opcao 3|option 3|opcion 3|numero 3|number 3)\b|^\s*#?3\s*[.!]?\s*$/],
]
const LAST = /\b(ultim[oa]|last)\b/

// Horas citadas: "15h30", "15:30", "3:30pm", "3pm", "as 15", "at 3". Devolve [{h, mi, ampm}].
function times(t) {
  const out = []
  for (const m of t.matchAll(/\b(\d{1,2})\s*(?:[:h.]\s*(\d{2}))\s*(am|pm)?\b|\b(\d{1,2})\s*h\b|\b(\d{1,2})\s*(am|pm)\b|\b(?:as|at|a las|a la|para as|para las)\s+(\d{1,2})\b/g)) {
    const h = +(m[1] ?? m[4] ?? m[5] ?? m[7]); const mi = m[2] ? +m[2] : 0; const ap = m[3] || m[6] || null
    if (h >= 0 && h <= 24 && mi < 60) out.push({ h, mi, ap })
  }
  return out
}
function hourMatches(tm, p) {
  if (tm.mi !== p.mi) return false
  if (tm.ap === "pm") return (tm.h % 12) + 12 === p.h
  if (tm.ap === "am") return tm.h % 12 === p.h
  return tm.h === p.h || (tm.h <= 12 && (tm.h % 12) + 12 === p.h) // "3:30" sem am/pm: 3h30 ou 15h30
}
function dateMatches(t, p) {
  for (const m of t.matchAll(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/g)) {
    const a = +m[1], b = +m[2]
    if ((a === p.d && b === p.mo) || (a === p.mo && b === p.d)) return true
  }
  return false
}

/** slots = [{id, start, end}] (conv.offered_slots). Retorna o slot escolhido ou null. */
function chosenSlot(text, slots) {
  if (!slots?.length) return null
  let t = strip(text).replace(/[^a-z0-9:./# ]/g, " ").replace(/\s+/g, " ").trim()
  if (!t || t.split(" ").length > 14 || String(text).includes("?")) return null
  t = t.replace(/\bsegunda (opcao|horario|alternativa)\b/g, "segundo")
  if (NEGATION.test(t)) return null
  const parts = slots.map(s => ({ s, p: zoneParts(s.start) }))

  const tms = times(t)
  const wds = Object.entries(WEEKDAY).filter(([, re]) => re.test(t)).map(([k]) => k)
  const hasDate = parts.some(({ p }) => dateMatches(t, p))
  if (tms.length || wds.length || hasDate) {
    let c = parts
    if (tms.length) c = c.filter(({ p }) => tms.some(tm => hourMatches(tm, p)))
    if (wds.length) c = c.filter(({ p }) => wds.includes(p.wd))
    if (hasDate) c = c.filter(({ p }) => dateMatches(t, p))
    return c.length === 1 ? c[0].s : null
  }
  if (slots.length === 1 && AFFIRM.test(t)) return slots[0] // um unico horario oferecido: "sim" confirma
  if (LAST.test(t)) return slots[slots.length - 1]
  for (const [i, re] of ORDINALS) if (re.test(t) && slots[i]) return slots[i]
  return null
}
const rejectsSlot = text => NEGATION.test(strip(text).replace(/[^a-z0-9 ]/g, " "))
export { chosenSlot, rejectsSlot }
