"use strict"
// Servico do agente: liga o WhatsApp do 863 (QR, whatsapp-web.js) ao nucleo (filtro -> IA -> agenda -> registro -> aviso).
// Isolado do wa-bridge dos clientes: processo, porta, pasta de sessao e dados proprios.
// MODO TESTE (padrao): le mensagens reais mas NAO envia nada a ninguem — grava "enviaria" em outbox.jsonl.
const fs = require("fs"), path = require("path"), http = require("http")
const { load } = require("./config")
const { createStore, mask } = require("./store")
const { createAgent } = require("./agent")
const { openaiLLM } = require("./llm")
const { makeCalendar } = require("./calendar")
const { digits } = require("./phone")

const cfg = load()
const store = createStore(cfg.dataDir)
const log = (...a) => console.log(`[v247][${cfg.mode}]`, ...a)
const DISABLED_FILE = path.join(cfg.dataDir, "DISABLED")
const isDisabled = () => fs.existsSync(DISABLED_FILE)

function formLeads() {
  try { const j = JSON.parse(fs.readFileSync(cfg.formLeadsFile, "utf8")); return Array.isArray(j) ? j : [] } catch { return [] }
}

let client = null, isReady = false, currentQR = null, lastQrAt = 0, myNumber = ""
const ourSent = new Map() // msgId -> ts (para nao confundir envio do agente com "Leandro digitou")

const canSendReal = phone => cfg.mode === "live" || cfg.testAllowlist.includes(digits(phone))

async function sendText(phone, text, meta = {}) {
  if (!canSendReal(phone)) { store.outbox({ to: mask(phone), would_send: true, mode: cfg.mode, tipo: meta.tipo, chars: text.length, text }); return }
  if (!isReady) throw new Error("whatsapp_nao_pronto")
  const chatId = `${digits(phone)}@c.us`
  try { const chat = await client.getChatById(chatId); await chat.sendStateTyping() } catch {}
  await new Promise(r => setTimeout(r, Math.min(6000, 800 + text.length * 25))) // ritmo humano
  const m = await client.sendMessage(chatId, text)
  ourSent.set(m.id._serialized, Date.now())
  store.outbox({ to: mask(phone), sent: true, mode: cfg.mode, tipo: meta.tipo, chars: text.length })
}

async function notifyOwner(text) {
  store.outbox({ to: "LEANDRO", aviso: true, mode: cfg.mode, text })
  if (cfg.mode !== "live" && !cfg.testAllowlist.includes(cfg.notifyTo)) return // teste: nao mexe no WhatsApp do dono
  if (!isReady) { store.event("aviso_nao_enviado", { motivo: "whatsapp_nao_pronto" }); return }
  const to = cfg.notifyTo || cfg.ownerNumber
  try { const m = await client.sendMessage(`${to}@c.us`, text); ourSent.set(m.id._serialized, Date.now()) }
  catch (e) { store.event("aviso_falhou", { erro: e.message }) }
}

const llm = openaiLLM(cfg.llm)
const cal = makeCalendar(cfg.calendar)
const agent = createAgent({ cfg, store, llm, cal, formLeads, send: sendText, notifyOwner })

// ---- Entrada: debounce por contato, uma conversa por vez ----
const buffers = new Map(), chains = new Map()
function enqueue(key, job) { const p = (chains.get(key) || Promise.resolve()).then(job).catch(e => store.event("erro_processando", { erro: e.message })); chains.set(key, p); p.finally(() => chains.get(key) === p && chains.delete(key)) }

async function resolvePhone(msg, contact) {
  const raw = msg.from || ""
  if (raw.endsWith("@c.us")) return digits(raw)
  if (contact?.number) return digits(contact.number)
  if (raw.endsWith("@lid")) { try { const r = await client.getContactLidAndPhone([raw]); const pn = r?.[0]?.pn; if (pn) return digits(pn) } catch {} }
  return ""
}

async function onMessage(msg) {
  if (isDisabled()) return
  const from = msg.from || ""
  if (msg.fromMe || from.endsWith("@g.us") || from.includes("broadcast") || from.endsWith("@newsletter") || msg.isStatus) { store.ignored(from.slice(-6), "grupo_status_ou_proprio", Date.now()); return }
  let contact = null; try { contact = await msg.getContact() } catch {}
  const phone = await resolvePhone(msg, contact)
  if (!phone) { store.ignored("", "telefone_nao_resolvido", Date.now()); return }
  const key = phone
  const b = buffers.get(key) || { texts: [], timer: null, last: null }
  b.texts.push(msg.body || ""); b.last = { msg, contact }
  clearTimeout(b.timer); buffers.set(key, b)
  b.timer = setTimeout(() => { buffers.delete(key); enqueue(key, () => handleBuffered(phone, b)) }, cfg.debounceMs)
}

async function handleBuffered(phone, b) {
  const { msg, contact } = b.last
  let isSavedContact = null, firstInboundText = null, lastOwnerMessageAt = null
  try { if (contact && typeof contact.isMyContact === "boolean") isSavedContact = contact.isMyContact } catch {}
  let chat = null
  try {
    chat = await msg.getChat()
    const hist = await chat.fetchMessages({ limit: 30 })
    if (hist.length < 30) { const first = hist.find(m => !m.fromMe); if (first && hist[0] && !hist[0].fromMe) firstInboundText = first.body || "" }
    const mine = hist.filter(m => m.fromMe && !ourSent.has(m.id._serialized) && !/^#agente\b/i.test(m.body || "")).map(m => m.timestamp * 1000)
    if (mine.length) lastOwnerMessageAt = Math.max(...mine)
    if (chat.isGroup) { store.ignored(phone, "grupo", Date.now()); return }
  } catch (e) { store.event("erro_historico", { erro: e.message }) }
  const text = b.texts.filter(Boolean).join("\n")
  const r = await agent.handleInbound({ phone, name: contact?.pushname || "", text, type: msg.type === "chat" ? "chat" : msg.type, isSavedContact, firstInboundText, lastOwnerMessageAt, now: Date.now() })
  log("inbound", mask(phone), "->", r.action, r.reason || r.motivo || "")
}

function onMessageCreate(msg) {
  if (!msg.fromMe) return
  if (ourSent.has(msg.id?._serialized)) return
  const to = msg.to || ""
  if (to.endsWith("@g.us") || to.includes("broadcast")) return
  const body = String(msg.body || "").trim()
  const phone = digits(to)
  if (!phone) return
  if (/^#agente\b/i.test(body)) { const r = agent.mark(phone); log("marcar", mask(phone), JSON.stringify(r)); return }
  if (/^#agente\s*(off|parar|pausar)\b/i.test(body)) return
  agent.ownerTyped(phone)
}

function start() {
  const { Client, LocalAuth } = require("whatsapp-web.js")
  const qrcode = require("qrcode")
  const sessionDir = path.join(cfg.dataDir, "..", "session-" + cfg.mode)
  fs.mkdirSync(sessionDir, { recursive: true })
  client = new Client({
    authStrategy: new LocalAuth({ clientId: "vendedor247", dataPath: sessionDir }),
    puppeteer: { headless: true, executablePath: process.env.V247_CHROME || undefined, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] },
  })
  client.on("qr", async qr => { lastQrAt = Date.now(); currentQR = await qrcode.toDataURL(qr); log("QR gerado") })
  client.on("ready", () => { isReady = true; currentQR = null; myNumber = client.info?.wid?.user || ""; log("READY", mask(myNumber)) })
  client.on("authenticated", () => log("authenticated"))
  client.on("disconnected", reason => { isReady = false; log("DISCONNECTED", reason); store.event("desconectado", { reason }) })
  client.on("message", m => onMessage(m).catch(e => store.event("erro_onmessage", { erro: e.message })))
  client.on("message_create", onMessageCreate)
  client.initialize().catch(e => { log("initialize falhou", e.message); process.exit(1) })
  setInterval(() => { for (const [k, t] of ourSent) if (Date.now() - t > 3600e3) ourSent.delete(k) }, 600e3).unref()
  setInterval(() => { if (!isReady || isDisabled()) return; agent.tick().catch(e => store.event("erro_tick", { erro: e.message })) }, 60e3).unref()
}

// ---- API local (127.0.0.1) — exige V247_API_KEY ----
function api() {
  const send = (res, code, obj, type = "application/json") => { res.writeHead(code, { "Content-Type": type }); res.end(typeof obj === "string" ? obj : JSON.stringify(obj)) }
  http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x")
    if (url.pathname === "/health") return send(res, 200, { ok: true, mode: cfg.mode, ready: isReady, disabled: isDisabled() })
    const key = (req.headers.authorization || "").replace(/^Bearer\s+/i, "")
    if (!cfg.apiKey || key !== cfg.apiKey) return send(res, 401, { error: "unauthorized" })
    let body = ""; for await (const c of req) { body += c; if (body.length > 1e5) break }
    let j = {}; try { j = body ? JSON.parse(body) : {} } catch {}
    if (url.pathname === "/status") {
      const convs = store.listConvs(), by = {}
      for (const c of convs) by[c.status] = (by[c.status] || 0) + 1
      return send(res, 200, { mode: cfg.mode, ready: isReady, number: mask(myNumber), qr_available: !!currentQR, qr_age_s: currentQR ? Math.round((Date.now() - lastQrAt) / 1000) : null, calendar: cal.kind, llm_key_set: !!cfg.llm.key, form_leads: formLeads().length, disabled: isDisabled(), conversas: by })
    }
    if (url.pathname === "/qr") { if (!currentQR) return send(res, 404, { error: "sem QR (ja conectado ou ainda iniciando)" }); return send(res, 200, `<img src="${currentQR}" width=320><p>QR vale ~40 s; atualize a pagina.</p>`, "text/html") }
    if (url.pathname === "/disable" && req.method === "POST") { fs.writeFileSync(DISABLED_FILE, new Date().toISOString()); return send(res, 200, { disabled: true }) }
    if (url.pathname === "/enable" && req.method === "POST") { try { fs.unlinkSync(DISABLED_FILE) } catch {} ; return send(res, 200, { disabled: false }) }
    if (url.pathname === "/mark" && req.method === "POST") return send(res, 200, agent.mark(j.phone || ""))
    if (url.pathname === "/conversations") return send(res, 200, store.listConvs().map(c => ({ phone: mask(c.phone), nome: c.name, empresa: c.company, status: c.status, motivo_entrada: c.eligible_reason, idioma: c.lang, msgs: c.messages.length, demo: c.booking ? c.booking.start : null, handoff: c.handoff?.motivo || null })))
    return send(res, 404, { error: "not found" })
  }).listen(cfg.port, cfg.host, () => log("API em", cfg.host + ":" + cfg.port))
}

process.on("unhandledRejection", e => log("unhandledRejection", e?.message))
process.on("uncaughtException", e => { log("uncaughtException", e?.message) })
api(); start()
