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
module.exports = { digits, samePhone }
