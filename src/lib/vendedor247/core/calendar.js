"use strict"
// Agenda: horarios REAIS do Google Agenda do Leandro (evento 30 min com Meet, fuso ET).
// Sem credencial Google -> mode "unavailable": o agente NAO oferece horario; passa ao Leandro.
const ZONE = "America/New_York"

function zoneParts(ms, zone = ZONE) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" })
  const o = {}
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, wd: o.weekday }
}
// Hora de parede em `zone` -> instante UTC (ms). Resolve DST iterando o deslocamento.
function zonedToUtc(y, mo, d, h, mi, zone = ZONE) {
  let guess = Date.UTC(y, mo - 1, d, h, mi)
  for (let i = 0; i < 3; i++) {
    const p = zoneParts(guess, zone)
    const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi)
    guess += Date.UTC(y, mo - 1, d, h, mi) - asUtc
  }
  return guess
}
const WD_PT = { Mon: "Seg", Tue: "Ter", Wed: "Qua", Thu: "Qui", Fri: "Sex", Sat: "Sáb", Sun: "Dom" }
const WD_EN = { Mon: "Mon", Tue: "Tue", Wed: "Wed", Thu: "Thu", Fri: "Fri", Sat: "Sat", Sun: "Sun" }
const WD_ES = { Mon: "Lun", Tue: "Mar", Wed: "Mié", Thu: "Jue", Fri: "Vie", Sat: "Sáb", Sun: "Dom" }

function formatSlot(ms, lang = "pt") {
  const p = zoneParts(ms)
  const wd = ({ pt: WD_PT, en: WD_EN, es: WD_ES }[lang] || WD_PT)[p.wd]
  const dd = String(p.d).padStart(2, "0"), mm = String(p.mo).padStart(2, "0")
  const hh = p.mi === 0 ? `${p.h}h00` : `${p.h}h${String(p.mi).padStart(2, "0")}`
  if (lang === "en") {
    const h12 = p.h % 12 || 12, ap = p.h >= 12 ? "PM" : "AM"
    return `${wd} ${mm}/${dd}, ${h12}:${String(p.mi).padStart(2, "0")} ${ap} ET`
  }
  return `${wd} ${dd}/${mm}, ${hh} ET`
}

/** Gera ate `count` horarios livres, espalhados em dias diferentes. busy = [{start,end}] em ms. Funcao pura. */
function pickSlots({ now, busy, cfg, count = 3 }) {
  const step = cfg.slotMin * 60e3, buf = cfg.bufferMin * 60e3
  const earliest = now + cfg.minNoticeH * 3600e3
  const byDay = []
  const t0 = zoneParts(now)
  for (let i = 0; i <= cfg.horizonDays; i++) {
    const day = new Date(Date.UTC(t0.y, t0.mo - 1, t0.d + i, 12))
    const wd = zoneParts(zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 12, 0)).wd
    if (wd === "Sat" || wd === "Sun") continue
    const free = []
    for (let h = cfg.startHour; h < cfg.endHour; h++) for (const mi of [0, 30]) {
      const s = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, mi)
      const e = s + step
      if (s < earliest) continue
      if (zoneParts(e).h * 60 + zoneParts(e).mi > cfg.endHour * 60 && zoneParts(e).d === zoneParts(s).d) continue
      if (busy.some(b => s < b.end + buf && e > b.start - buf)) continue
      free.push(s)
    }
    if (free.length) byDay.push(free)
  }
  const out = []
  // 1o dia: manha; 2o dia: tarde; 3o dia: meio — variedade sem inventar nada.
  const prefs = [0, 0.7, 0.35]
  for (let i = 0; i < byDay.length && out.length < count; i++) {
    const free = byDay[i]
    out.push(free[Math.min(free.length - 1, Math.floor(free.length * prefs[i % 3]))])
  }
  // Poucos dias livres: completa com 2o horario do mesmo dia.
  for (let i = 0; i < byDay.length && out.length < Math.min(count, 2); i++) {
    const extra = byDay[i].find(s => !out.includes(s) && Math.abs(s - out[0]) >= 2 * step)
    if (extra) out.push(extra)
  }
  return out.sort((a, b) => a - b).map(start => ({ start, end: start + step }))
}

function googleCalendar(cfg, fetchImpl = fetch) {
  let tok = null, exp = 0
  async function token() {
    if (tok && Date.now() < exp - 60e3) return tok
    const r = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(15000),
    })
    if (!r.ok) throw new Error("google_token_" + r.status)
    const j = await r.json(); tok = j.access_token; exp = Date.now() + (j.expires_in || 3000) * 1000
    return tok
  }
  const api = async (url, init) => {
    const r = await fetchImpl(url, { ...init, headers: { Authorization: "Bearer " + await token(), "Content-Type": "application/json" }, signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw new Error("google_api_" + r.status)
    return r.json()
  }
  return {
    kind: "google",
    async busy(from, to) {
      const j = await api("https://www.googleapis.com/calendar/v3/freeBusy", { method: "POST", body: JSON.stringify({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), timeZone: ZONE, items: [{ id: cfg.calendarId }] }) })
      // freeBusy responde 200 mesmo quando a agenda deu erro (notFound, sem permissão): busy vem vazio e
      // parece "tudo livre". Sem a agenda na resposta ou com erros = erro, nunca horário livre.
      const keys = Object.keys(j.calendars || {})
      const c = j.calendars?.[cfg.calendarId] ?? (keys.length === 1 ? j.calendars[keys[0]] : undefined) // "primary" pode voltar com o e-mail como chave
      if (!c) throw new Error("google_agenda_ausente")
      if (Array.isArray(c.errors) && c.errors.length) throw new Error("google_agenda_erro_" + String(c.errors[0]?.reason || "desconhecido").replace(/[^a-zA-Z]/g, "").slice(0, 30))
      return (c.busy || []).map(b => ({ start: Date.parse(b.start), end: Date.parse(b.end) }))
    },
    async create({ start, end, summary, description, attendeeEmail, requestId }) {
      const body = { summary, description, start: { dateTime: new Date(start).toISOString(), timeZone: ZONE }, end: { dateTime: new Date(end).toISOString(), timeZone: ZONE }, conferenceData: { createRequest: { requestId, conferenceSolutionKey: { type: "hangoutsMeet" } } } }
      if (attendeeEmail) body.attendees = [{ email: attendeeEmail }]
      const j = await api(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cfg.calendarId)}/events?conferenceDataVersion=1&sendUpdates=${attendeeEmail ? "all" : "none"}`, { method: "POST", body: JSON.stringify(body) })
      const meet = j.hangoutLink || j.conferenceData?.entryPoints?.find(e => e.entryPointType === "video")?.uri
      if (!meet) throw new Error("google_sem_link_meet")
      return { eventId: j.id, meetLink: meet, htmlLink: j.htmlLink }
    },
  }
}

/** Agenda de TESTE: nao fala com o Google. Resultados vem rotulados "simulada" nos relatorios. */
function fakeCalendar(busy = []) {
  const created = []
  return {
    kind: "simulada", created,
    async busy(from, to) { return busy.filter(b => b.start < to && b.end > from) },
    async create(ev) {
      const r = { eventId: "sim_" + (created.length + 1), meetLink: "https://meet.example.invalid/sim-" + (created.length + 1), htmlLink: "" }
      created.push({ ...ev, ...r }); return r
    },
  }
}

function makeCalendar(cfg) {
  if (cfg.mode === "google" && cfg.clientId && cfg.clientSecret && cfg.refreshToken) return googleCalendar(cfg)
  return { kind: "unavailable" }
}

async function offerSlots(cal, cfg, now = Date.now()) {
  if (cal.kind === "unavailable") return { ok: false, reason: "agenda_indisponivel" }
  try {
    const busy = await cal.busy(now, now + (cfg.horizonDays + 1) * 86400e3)
    const slots = pickSlots({ now, busy, cfg })
    if (!slots.length) return { ok: false, reason: "sem_horario_livre" }
    return { ok: true, slots }
  } catch (e) { return { ok: false, reason: "erro_agenda:" + e.message } }
}

module.exports = { ZONE, zoneParts, zonedToUtc, formatSlot, pickSlots, googleCalendar, fakeCalendar, makeCalendar, offerSlots }
