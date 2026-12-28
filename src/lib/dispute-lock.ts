import type Stripe from 'stripe'
import type { createAdminClient } from './supabase/admin'

type Db = ReturnType<typeof createAdminClient>
type StripeLike = Pick<Stripe, 'subscriptions'>

/**
 * TRAVA DE CONTESTAÇÃO (28/12/2026): abriu disputa → cancela as assinaturas do cliente
 * e bloqueia a conta. Só vale para disputa aberta a partir daqui; as antigas (Paulo,
 * Ivone, Sebastian) ficam como estão, mesmo que a Stripe reenvie um evento delas.
 */
export const DISPUTE_LOCK_SINCE = Date.parse('2026-12-28T00:00:00-05:00') / 1000

const ALIVE = ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete']
const CLAIM_MS = 2 * 60_000

export type DisputeLockResult =
  | { outcome: 'not_applicable' | 'already_locked' | 'in_progress' | 'no_buyer' }
  | { outcome: 'admin'; buyer: string }
  | { outcome: 'locked' | 'incomplete'; buyer: string; cancelled: string[]; errors: string[]; attempts: number }

type LockRow = { done?: boolean; attempts?: number; started_at?: string | null }

/** Consulta do banco (warning_*) ainda não é contestação; disputa ganha não pune ninguém. */
export function disputeLocksAccount(dispute: Pick<Stripe.Dispute, 'created' | 'status'>): boolean {
  if (dispute.created < DISPUTE_LOCK_SINCE) return false
  const status = String(dispute.status)
  return !status.startsWith('warning_') && status !== 'won' && status !== 'prevented'
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

/**
 * Uma vez por disputa. A linha `dispute_lock:<id>` garante duas coisas: eventos que chegam
 * juntos não repetem o trabalho, e se o dono reativar a conta, um evento atrasado da mesma
 * disputa não bloqueia de novo. Falha deixa a linha aberta para a próxima tentativa da Stripe.
 */
export async function lockDisputedAccount(
  db: Db, stripe: StripeLike,
  input: { dispute: Pick<Stripe.Dispute, 'id' | 'created' | 'status'>; buyerId: string | null; customerId: string | null; now?: number },
): Promise<DisputeLockResult> {
  const { dispute, buyerId } = input
  const now = input.now ?? Date.now()
  if (!disputeLocksAccount(dispute)) return { outcome: 'not_applicable' }
  if (!buyerId) return { outcome: 'no_buyer' }

  const key = `dispute_lock:${dispute.id}`
  const startedAt = new Date(now).toISOString()
  let attempts = 1
  const { error: claimError } = await db.from('settings')
    .insert({ key, value: { done: false, attempts, started_at: startedAt, buyer_id: buyerId }, updated_at: startedAt })
  if (claimError) {
    if (!/duplicate|unique/i.test(claimError.message)) throw claimError
    const { data, error } = await db.from('settings').select('value').eq('key', key).single()
    if (error) throw error
    const row = (data.value || {}) as LockRow
    if (row.done) return { outcome: 'already_locked' }
    if (row.started_at && now - Date.parse(row.started_at) < CLAIM_MS) return { outcome: 'in_progress' }
    attempts = (row.attempts || 1) + 1
  }

  const save = async (value: Record<string, unknown>) => {
    const { error } = await db.from('settings').upsert(
      { key, value: { buyer_id: buyerId, attempts, started_at: startedAt, ...value }, updated_at: startedAt },
      { onConflict: 'key' },
    )
    if (error) throw error
  }

  const { data: buyer, error: buyerError } = await db.from('buyers')
    .select('id, name, email, is_admin, crm_subscription_id, stripe_customer_id').eq('id', buyerId).single()
  if (buyerError) {
    const errors = [`ler cadastro: ${buyerError.message}`]
    await save({ done: false, started_at: null, errors })
    return { outcome: 'incomplete', buyer: buyerId, cancelled: [], errors, attempts }
  }
  const label = `${buyer.name || '—'} (${buyer.email || '—'})`
  if (buyer.is_admin === true) {
    await save({ done: true, skipped: 'admin' })
    return { outcome: 'admin', buyer: label }
  }

  const errors: string[] = []
  const cancelled: string[] = []

  // 1) Bloqueio primeiro: mesmo com a Stripe fora do ar, para de entregar lead e de vender.
  const { error: blockError } = await db.from('buyers').update({ is_active: false }).eq('id', buyer.id)
  if (blockError) errors.push(`bloqueio: ${blockError.message}`)

  // 2) Todas as assinaturas deste cliente (CRM e add-ons). A conta Stripe é compartilhada:
  //    só cancela a que tem o buyer_id dele ou é a registrada no cadastro.
  const ids = new Set<string>()
  const customers = new Set([input.customerId, buyer.stripe_customer_id].filter((id): id is string => !!id))
  for (const customer of customers) {
    try {
      const list = await stripe.subscriptions.list({ customer, status: 'all', limit: 100 })
      for (const sub of list.data) {
        if (!ALIVE.includes(sub.status)) continue
        if (sub.metadata?.buyer_id === buyer.id || sub.id === buyer.crm_subscription_id) ids.add(sub.id)
      }
    } catch (error) { errors.push(`listar assinaturas: ${message(error)}`) }
  }
  if (buyer.crm_subscription_id && !ids.has(buyer.crm_subscription_id)) {
    try {
      const sub = await stripe.subscriptions.retrieve(buyer.crm_subscription_id)
      if (ALIVE.includes(sub.status)) ids.add(sub.id)
    } catch (error) {
      if ((error as { code?: string })?.code !== 'resource_missing') errors.push(`ler assinatura: ${message(error)}`)
    }
  }
  for (const id of ids) {
    try {
      await stripe.subscriptions.cancel(id)
      cancelled.push(id)
    } catch (error) {
      if ((error as { code?: string })?.code === 'resource_missing') cancelled.push(id)
      else errors.push(`cancelar ${id}: ${message(error)}`)
    }
  }

  // started_at vazio libera a próxima tentativa na hora; preenchido segura só evento simultâneo.
  await save({ done: errors.length === 0, started_at: errors.length ? null : startedAt, cancelled, errors })
  return { outcome: errors.length ? 'incomplete' : 'locked', buyer: label, cancelled, errors, attempts }
}

/** Um aviso por disputa: quem fez o trabalho avisa; evento repetido ou simultâneo fica quieto. */
export function disputeNeedsAlert(eventType: string, result: DisputeLockResult): boolean {
  if (result.outcome === 'locked' || result.outcome === 'admin') return true
  if (result.outcome === 'incomplete') return result.attempts === 1
  if (result.outcome === 'already_locked' || result.outcome === 'in_progress') return false
  return eventType === 'charge.dispute.created'
}

/** Linhas do aviso ao dono: o que foi feito sozinho e o que sobrou para ele. */
export function disputeLockSummary(result: DisputeLockResult): string {
  switch (result.outcome) {
    case 'locked':
      return `🔒 *Já feito:* conta de ${result.buyer} bloqueada e ${result.cancelled.length} assinatura(s) cancelada(s).\nPara liberar: Admin → Compradores → Reativar.`
    case 'incomplete':
      return `⚠️ *Trava incompleta* em ${result.buyer}: ${result.errors.join(' | ')}\nO sistema tenta de novo sozinho. Confira em Admin → Compradores.`
    case 'admin':
      return `ℹ️ ${result.buyer} é administrador: nada foi bloqueado.`
    case 'no_buyer':
      return '⚠️ *Não achei o cliente desta cobrança:* nada foi bloqueado. Bloqueie na mão em Admin → Compradores.'
    default:
      return ''
  }
}
