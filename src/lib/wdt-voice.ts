export const WDT = '00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f'
export const SALES = '495bab83-f0b9-4e68-a3ec-61e6bfdebf18'
export const NO_ANSWER = '7dc846f8-02ac-4620-9a0e-b5a41fa1cd74'
export const CALL_NOW_ACTION = 'Quero uma ligação agora'
// Rótulos literais do botão único de /vendedor que pedem a ligação imediata (o texto do aviso continua o mesmo).
export const CALL_NOW_ACTIONS: readonly string[] = [CALL_NOW_ACTION, 'Entrar em contato']
export const isCallNow = (action: unknown) => typeof action === 'string' && CALL_NOW_ACTIONS.includes(action)
export const E164 = /^\+[1-9]\d{7,14}$/
export type Env = Record<string, string | undefined>

function utc(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value)) return NaN
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(\d\d)Z$/, (_, ss) => value.includes('.') ? `${ss}Z` : `${ss}.000Z`) ? ms : NaN
}

// O segredo autentica o servidor do site. URL ou texto fornecidos pelo visitante não bastam.
export function authorizedVoice(value: unknown, phone: string, page: string, received: string, now: number, literal?: string) {
  if (!literal?.trim() || !value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  const at = utc(v.at)
  const keys = Object.keys(v).sort().join(',')
  const fields = 'at,granted,phone,scope,text,version'
  return (keys === fields || (keys === `action,${fields}` && isCallNow(v.action)))
    && v.version === 'wdt-voice-v1' && v.scope === 'vendedor_initial_and_followup'
    && v.granted === true && v.text === literal && E164.test(phone) && v.phone === phone
    && /^(?:https:\/\/wdtagencia\.digital)?\/vendedor\/?(?:[?#].*)?$/.test(page)
    && Math.abs(utc(received) - at) <= 60_000 && now - at >= -30_000 && now - at <= 300_000
}
