"use strict"
// Atualiza data/<modo>/form-leads.json com os leads do formulario /vendedor (Vercel Blob privado `wdt-leads`).
// Precisa de BLOB_READ_WRITE_TOKEN no ambiente (pedir ao Leandro; nao e do Lead4Pro). Roda por cron a cada 5 min.
// Grava so o necessario para o filtro: nome, whatsapp (E.164), empresa, recebido.
const fs = require("fs"), path = require("path")
const { load } = require("../src/config")
const cfg = load()
;(async () => {
  const { list, get } = require("@vercel/blob")
  const out = []; let cursor
  do { const r = await list({ prefix: "leads/vendedor/", cursor }); for (const b of r.blobs) {
    const g = await get(b.pathname, { access: "private" }); const l = JSON.parse(await new Response(g.stream).text())
    if (/TESTE/i.test(`${l.nome} ${l.empresa}`)) continue
    out.push({ nome: l.nome, whatsapp: l.whatsapp, empresa: l.empresa, recebido: l.recebido })
  } cursor = r.cursor } while (cursor)
  fs.mkdirSync(path.dirname(cfg.formLeadsFile), { recursive: true })
  fs.writeFileSync(cfg.formLeadsFile + ".tmp", JSON.stringify(out)); fs.renameSync(cfg.formLeadsFile + ".tmp", cfg.formLeadsFile)
  console.log("form-leads:", out.length)
})().catch(e => { console.error("ERRO:", e.message); process.exit(1) })
