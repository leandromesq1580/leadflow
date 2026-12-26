import { after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { handleSiteLeadIntake, type SiteLeadCreated } from '@/lib/site-lead-intake'
import { processSequencesForLead } from '@/lib/sequence-engine'
import { attemptJarvisCall, defaultJarvisDeps, enqueueJarvisCall } from '@/lib/jarvis-call'

export const maxDuration = 30

/** A RPC 084 já confirmou lead, cartão e inscrições na mesma transação. */
async function dispatchCreatedLead(created: SiteLeadCreated) {
  // Ligação do JARVIS (flag JARVIS_CALL_ENABLED=1, só WDT): enfileira e segura o 1º WhatsApp ANTES do
  // disparo abaixo. Nunca lança; sem a flag é no-op e o fluxo é exatamente o de antes.
  let jarvisQueued = false
  let deps: ReturnType<typeof defaultJarvisDeps> | null = null
  try {
    deps = defaultJarvisDeps()
    jarvisQueued = (await enqueueJarvisCall(created, deps)).enqueued
  } catch (err) { console.error('[site-lead] fila da ligação falhou (lead mantido):', (err as Error)?.message) }
  // Só afterCreate (nunca dedupe). Não reinscrever: isso poderia rearmar estados finais.
  // O engine aplica vencimento, janela, supressão, claim/lease e dedupe de envio.
  // Nenhuma inscrição elegível = no-op; o cron cobre falha/morte desta execução.
  try {
    after(async () => {
      // A ligação sai depois do 200 ao site. Se não der agora, o cron /api/cron/jarvis-calls liga.
      if (jarvisQueued && deps) await attemptJarvisCall(created.leadId, deps)
      try { await processSequencesForLead(created.leadId) }
      catch (err) { console.error('[site-lead] disparo inicial falhou (cron cobre):', (err as Error)?.message) }
    })
  } catch (err) { console.error('[site-lead] after() indisponível (cron cobre):', (err as Error)?.message) }
}

/**
 * POST /api/webhook/site-lead — entrada dos leads do site wdtagencia.digital/vendedor.
 * Autenticado por `x-intake-secret` (SITE_LEAD_INTAKE_SECRET). Body:
 * { nome, whatsapp (E.164), empresa, pagina, recebido, idem }.
 * Cria lead + cartão em Vendas → "Novo lead" do Leandro e, só se o lead for novo, o
 * inscreve nas sequências com gatilho nesse estágio. Resposta { ok, lead_id, deduped }.
 */
export async function POST(request: Request) {
  // Cliente criado só depois da autenticação: sem segredo válido nada toca o banco.
  const db = { rpc: (fn: string, args: Record<string, unknown>) => createAdminClient().rpc(fn, args) }
  return handleSiteLeadIntake(request, db, process.env, { afterCreate: dispatchCreatedLead })
}
