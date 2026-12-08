/**
 * Configuração do agente "Vendedor 24/7" (canal WhatsApp do Leandro).
 *
 * MODO TESTE é o padrão: nada sai para lead real. Só `settings.vendedor247.mode = 'live'`
 * (gravado depois do "sim" do Leandro) liga o envio. A chave do modelo é a MESMA variável
 * do app (`OPENAI_API_KEY`); o valor nunca é logado nem gravado.
 */
export const V247_OWNER_BUYER_ID = '00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' // Leandro — dono do canal 863-280-8023
export const V247_SETTINGS_KEY = 'vendedor247'
export const V247_DEBOUNCE_MS = 6000

export type V247Settings = {
  /** Só `true` liga. Falso/ausente = o webhook ignora o agente por completo (kill switch). */
  enabled: boolean
  mode: 'test' | 'live'
  /** Números que recebem resposta REAL mesmo em modo teste (ex.: 2º celular do Leandro, para o teste real). */
  allowlist: string[]
  /** Telefone que recebe o aviso de demo/passagem (padrão: o 863 do próprio Leandro). */
  notifyTo: string
}

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')

export function parseSettings(value: unknown, env: Record<string, string | undefined> = process.env): V247Settings {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return {
    enabled: v.enabled === true, // sem linha em settings = DESLIGADO (só liga com ação explícita)
    mode: v.mode === 'live' ? 'live' : 'test', // qualquer outra coisa = teste (fail-safe)
    allowlist: Array.isArray(v.allowlist) ? v.allowlist.map(digits).filter(Boolean) : [],
    notifyTo: digits(v.notify_to) || digits(env.ADMIN_WHATSAPP) || '18632808023',
  }
}

const int = (v: string | undefined, d: number) => { const n = parseInt(v ?? '', 10); return Number.isFinite(n) ? n : d }

/** Config do núcleo (mesmos campos que o serviço isolado usava). */
export function coreConfig(s: V247Settings, env: Record<string, string | undefined> = process.env) {
  return {
    mode: s.mode,
    denylist: ['17867442126', '18632808696'], // 786 (avisos) e 863-280-8696 (vendas): nunca são lead
    formLeadsWindowH: 72,
    pauseHours: 24,
    maxLeadMsgsPerConv: 40,
    maxAgentMsgsPerHour: 12,
    followupAfterH: [2, 24],
    llm: {
      provider: 'openai',
      model: (env.V247_LLM_MODEL || 'gpt-6.1-sol').trim(),
      key: (env.OPENAI_API_KEY || '').trim(),
    },
    calendar: {
      // Google Agenda só liga com as 3 credenciais; sem elas o agente NÃO inventa horário (passa ao Leandro).
      mode: env.V247_GOOGLE_REFRESH_TOKEN ? 'google' : 'unavailable', // makeCalendar exige as 3 credenciais
      calendarId: (env.V247_GCAL_ID || 'primary').trim(),
      clientId: (env.V247_GOOGLE_CLIENT_ID || '').trim(),
      clientSecret: (env.V247_GOOGLE_CLIENT_SECRET || '').trim(),
      refreshToken: (env.V247_GOOGLE_REFRESH_TOKEN || '').trim(),
      zone: 'America/New_York',
      startHour: int(env.V247_DEMO_START_HOUR, 10),
      endHour: int(env.V247_DEMO_END_HOUR, 17),
      minNoticeH: int(env.V247_MIN_NOTICE_H, 3),
      horizonDays: int(env.V247_HORIZON_DAYS, 7),
      slotMin: 30,
      bufferMin: 15,
    },
  }
}

export type CoreConfig = ReturnType<typeof coreConfig>
