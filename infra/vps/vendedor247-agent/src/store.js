"use strict"
// Armazenamento em arquivos JSON (data/). Sem banco: o servico e isolado dos 58 canais.
// Privacidade: so conversas ELEGIVEIS tem texto gravado. Mensagens ignoradas pelo filtro
// (familia, amigos, grupos) viram uma linha de decisao SEM conteudo e com telefone mascarado.
const fs = require("fs")
const path = require("path")
const { digits } = require("./phone")

const mask = p => { const d = digits(p); return d ? "***" + d.slice(-4) : "" }

function createStore(dir) {
  const convDir = path.join(dir, "conversations")
  fs.mkdirSync(convDir, { recursive: true })
  const file = p => path.join(convDir, digits(p) + ".json")
  const append = (name, obj) => fs.appendFileSync(path.join(dir, name), JSON.stringify(obj) + "\n")
  return {
    dir,
    getConv(phone) {
      try { return JSON.parse(fs.readFileSync(file(phone), "utf8")) } catch { return null }
    },
    saveConv(conv) {
      const f = file(conv.phone), tmp = f + ".tmp"
      fs.writeFileSync(tmp, JSON.stringify(conv, null, 2))
      fs.renameSync(tmp, f)
    },
    listConvs() {
      return fs.readdirSync(convDir).filter(n => n.endsWith(".json")).map(n => JSON.parse(fs.readFileSync(path.join(convDir, n), "utf8")))
    },
    event(type, data) { append("events.jsonl", { t: new Date().toISOString(), type, ...data }) },
    ignored(phone, reason, now) { append("events.jsonl", { t: new Date(now).toISOString(), type: "ignorado", phone: mask(phone), reason }) },
    outbox(entry) { append("outbox.jsonl", { t: new Date().toISOString(), ...entry }) },
  }
}
module.exports = { createStore, mask }
