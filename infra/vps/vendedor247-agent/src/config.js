"use strict"
const path = require("path")
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d }
const list = v => String(v || "").split(",").map(s => s.replace(/\D/g, "")).filter(Boolean)

// MODO TESTE e o padrao. Em teste o agente NUNCA envia a lead real: tudo vai para data/outbox.jsonl
// ("enviaria"). So V247_MODE=live liga o envio — exige o "sim" explicito do Leandro.
function load(env = process.env) {
  const mode = env.V247_MODE === "live" ? "live" : "test"
  const dataDir = env.V247_DATA_DIR || path.join(__dirname, "..", "data", mode)
  return {
    mode,
    dataDir,
    host: "127.0.0.1",
    port: int(env.V247_PORT, 3480),
    apiKey: env.V247_API_KEY || "",
    ownerNumber: String(env.V247_OWNER_NUMBER || "18632808023").replace(/\D/g, ""),
    // Numeros que recebem resposta REAL mesmo em modo teste (ex.: 2o celular do Leandro, para o teste real).
    testAllowlist: list(env.V247_TEST_ALLOWLIST),
    // Remetentes da propria empresa / avisos do sistema: nunca sao lead.
    denylist: ["17867442126", "18632808696", ...list(env.V247_DENYLIST)],
    // Destino do aviso ao Leandro. Vazio = conversa "Voce" do proprio 863.
    notifyTo: String(env.V247_NOTIFY_TO || "").replace(/\D/g, ""),
    formLeadsFile: env.V247_FORM_LEADS_FILE || path.join(dataDir, "form-leads.json"),
    formLeadsWindowH: int(env.V247_FORM_WINDOW_H, 72),
    pauseHours: int(env.V247_PAUSE_HOURS, 24),
    debounceMs: int(env.V247_DEBOUNCE_MS, 6000),
    maxLeadMsgsPerConv: int(env.V247_MAX_TURNS, 40),
    maxAgentMsgsPerHour: int(env.V247_MAX_PER_HOUR, 12),
    followupAfterH: [2, 24],
    llm: {
      provider: "openai",
      model: env.V247_LLM_MODEL || "gpt-6.1-sol",
      key: env.V247_LLM_KEY || "",
    },
    calendar: {
      mode: env.V247_CALENDAR || "unavailable", // google | unavailable
      calendarId: env.V247_GCAL_ID || "primary",
      clientId: env.V247_GOOGLE_CLIENT_ID || "",
      clientSecret: env.V247_GOOGLE_CLIENT_SECRET || "",
      refreshToken: env.V247_GOOGLE_REFRESH_TOKEN || "",
      zone: "America/New_York",
      startHour: int(env.V247_DEMO_START_HOUR, 10),
      endHour: int(env.V247_DEMO_END_HOUR, 17),
      minNoticeH: int(env.V247_MIN_NOTICE_H, 3),
      horizonDays: int(env.V247_HORIZON_DAYS, 7),
      slotMin: 30,
      bufferMin: 15,
    },
  }
}
module.exports = { load }
