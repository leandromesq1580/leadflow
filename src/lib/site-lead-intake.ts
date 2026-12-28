import { authorizedVoice, SALES, WDT } from './wdt-voice'
import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Entrada de leads do site (wdtagencia.digital/vendedor) no CRM do dono.
 * Não é entrega do marketplace: sem crédito e sem aviso a comprador. Lead + cartão +
 * dedupe e inscrições são atômicos na função SQL `site_lead_intake` (migration 084).
 * O gancho `afterCreate` apenas agenda o processamento das inscrições confirmadas,
 * nunca em dedupe. Falha no gancho não desfaz o lead; o cron cobre o processamento.
 */
export const SITE_LEAD_FORM = 'wdtagencia.digital/vendedor'
// Padrão: Leandro → funil Vendas → estágio "Novo lead". Trocável por variável de ambiente.
export const SITE_LEAD_DEFAULTS = {
  buyerId: '00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f',
  pipelineId: '495bab83-f0b9-4e68-a3ec-61e6bfdebf18',
  stageId: '8c96c75f-9a8c-4b13-b68b-2cb1afe67c17',
}
const MAX_BODY_BYTES = 8 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const E164 = /^\+?[1-9]\d{7,14}$/
const IDEM = /^[A-Za-z0-9._:\-]{1,128}$/

type Env = Record<string, string | undefined>
export type IntakeDb = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message?: string; code?: string } | null }> }

const json = (body: Record<string, unknown>, status: number) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })

const digest = (v: string) => createHash('sha256').update(v).digest()
export function secretMatches(provided: string | null, expected: string): boolean {
  // Comparação em tempo constante: os dois lados viram sha256 (mesmo tamanho).
  return timingSafeEqual(digest(provided ?? ''), digest(expected)) && !!provided
}

const text = (v: unknown, max: number): string | null => {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string') return null
  const t = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return t.length > max ? null : t
}

export function intakeTarget(env: Env) {
  const pick = (v: string | undefined, d: string) => (v && v.trim()) || d
  return {
    buyerId: pick(env.SITE_LEAD_INTAKE_BUYER_ID, SITE_LEAD_DEFAULTS.buyerId),
    pipelineId: pick(env.SITE_LEAD_INTAKE_PIPELINE_ID, SITE_LEAD_DEFAULTS.pipelineId),
    stageId: pick(env.SITE_LEAD_INTAKE_STAGE_ID, SITE_LEAD_DEFAULTS.stageId),
  }
}

export type SiteLeadCreated = { leadId: string; buyerId: string; stageId: string }
export type IntakeHooks = { afterCreate?: (created: SiteLeadCreated) => Promise<unknown>; afterCreateTimeoutMs?: number }
const AFTER_CREATE_TIMEOUT_MS = 10_000

/** Roda o gancho pós-criação isolado: nunca lança, nunca passa de 10 s, log sem PII. */
async function runAfterCreate(hook: NonNullable<IntakeHooks['afterCreate']>, created: SiteLeadCreated, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(() => hook(created)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs) }),
    ])
  } catch {
    console.error('[site-lead] inscrição em sequência falhou (lead mantido)')
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function handleSiteLeadIntake(request: Request, db: IntakeDb, env: Env, hooks: IntakeHooks = {}): Promise<Response> {
  const secret = (env.SITE_LEAD_INTAKE_SECRET || '').trim()
  // Sem segredo configurado a rota fica fechada (nunca aceita "sem autenticação").
  if (secret.length < 32) return json({ ok: false, error: 'intake_not_configured' }, 503)
  if (!secretMatches(request.headers.get('x-intake-secret'), secret)) return json({ ok: false, error: 'unauthorized' }, 401)

  const raw = await request.text().catch(() => null)
  if (raw === null || Buffer.byteLength(raw) > MAX_BODY_BYTES) return json({ ok: false, error: 'invalid_body' }, 400)
  let body: unknown
  try { body = JSON.parse(raw) } catch { return json({ ok: false, error: 'invalid_body' }, 400) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ ok: false, error: 'invalid_body' }, 400)
  const b = body as Record<string, unknown>

  const nome = text(b.nome, 120)
  const empresa = text(b.empresa, 200)
  const pagina = text(b.pagina, 300)
  const recebido = text(b.recebido, 40)
  const whatsapp = typeof b.whatsapp === 'string' ? b.whatsapp.replace(/[\s().-]/g, '') : null
  const idem = b.idem === undefined || b.idem === null || b.idem === '' ? null : (typeof b.idem === 'string' && IDEM.test(b.idem) ? b.idem : false)
  if (!nome) return json({ ok: false, error: 'invalid_nome' }, 400)
  if (!whatsapp || !E164.test(whatsapp)) return json({ ok: false, error: 'invalid_whatsapp' }, 400)
  if (empresa === null || pagina === null || recebido === null || idem === false) return json({ ok: false, error: 'invalid_field' }, 400)

  const target = intakeTarget(env)
  if (![target.buyerId, target.pipelineId, target.stageId].every(v => UUID.test(v))) return json({ ok: false, error: 'intake_not_configured' }, 503)

  const hasVoice = Object.prototype.hasOwnProperty.call(b, 'voice_consent')
  const authorized = hasVoice && !!idem && target.buyerId === WDT && target.pipelineId === SALES
    && target.stageId === SITE_LEAD_DEFAULTS.stageId && b.recebido === recebido && b.pagina === pagina
    && authorizedVoice(b.voice_consent, '+' + whatsapp.replace(/^\+/, ''), pagina, recebido, Date.now(), env.WDT_VOICE_V1_TEXT)
  const { data, error } = await db.rpc(hasVoice ? 'wdt_site_intake' : 'site_lead_intake', {
    ...(hasVoice ? { p_authorized: authorized } : {}),
    p_buyer: target.buyerId, p_pipeline: target.pipelineId, p_stage: target.stageId,
    p_name: nome, p_phone: whatsapp, p_form: SITE_LEAD_FORM, p_idem: idem,
    p_raw: { source: 'site_intake', empresa, pagina, recebido, ...(hasVoice ? { voice_consent: b.voice_consent } : {}) },
  })
  if (error) {
    console.error('[site-lead] falha na gravação')
    if (error.code === '22023') return json({ ok: false, error: 'invalid_field' }, 400)
    return json({ ok: false, error: 'intake_failed' }, 503)
  }
  const r = data as { lead_id?: unknown; created?: unknown; reason?: unknown } | null
  if (!r || typeof r.lead_id !== 'string' || !UUID.test(r.lead_id)) {
    console.error('[site-lead] resposta inesperada da função')
    return json({ ok: false, error: 'intake_failed' }, 503)
  }
  // Só `created === true` (lead novo nesta chamada). Dedupe (idem/phone_30d) nunca inscreve.
  if (r.created === true && hooks.afterCreate) await runAfterCreate(hooks.afterCreate, { leadId: r.lead_id, buyerId: target.buyerId, stageId: target.stageId }, hooks.afterCreateTimeoutMs ?? AFTER_CREATE_TIMEOUT_MS)
  return json({ ok: true, lead_id: r.lead_id, deduped: r.created === false }, 200)
}
