"use strict"
const digits = v => String(v || "").replace(/\D/g, "")
// Igualdade tolerante: E.164 igual, mesmos 10 ultimos digitos (US) ou variante do 9o digito BR.
function samePhone(a, b) {
  const x = digits(a), y = digits(b)
  if (!x || !y) return false
  if (x === y) return true
  if (x.startsWith("55") && y.startsWith("55")) {
    const strip = d => (d.length === 13 ? d.slice(0, 4) + d.slice(5) : d)
    return strip(x) === strip(y)
  }
  if (x.startsWith("55") || y.startsWith("55")) return false
  return x.length >= 10 && y.length >= 10 && x.slice(-10) === y.slice(-10)
}

/**
 * Lê a ORIGEM do contato no identificador bruto (JID), ANTES de ele virar só dígitos.
 * Depois da normalização um grupo ("120363...@g.us") é indistinguível de um telefone.
 * -> { isGroup, isBroadcast, valid, digits }.  `valid` = pode ser um telefone de verdade (E.164: 7 a 15 dígitos).
 * Grupo antigo ("<telefone>-<timestamp>") e número com mais de 15 dígitos também contam como grupo.
 */
function classifyContact(raw) {
  const s = String(raw == null ? "" : raw).trim().toLowerCase()
  const d = digits(s)
  const user = s.split("@")[0]
  const isBroadcast = /@(broadcast|newsletter)\b/.test(s) || user === "status" || /broadcast|status@/.test(s)
  const isGroup = /@g\.us\b/.test(s) || /^\d+-\d+$/.test(user) || d.length > 15
  return { isGroup, isBroadcast, valid: d.length >= 7 && d.length <= 15, digits: d }
}
module.exports = { digits, samePhone, classifyContact }
