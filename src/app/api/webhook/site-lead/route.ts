import { after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { handleSiteLeadIntake, type SiteLeadCreated } from '@/lib/site-lead-intake'
import { enrollSiteLeadAndDispatch } from '@/lib/site-lead-sequences'
import { siteLeadSequencePorts } from '@/lib/site-lead-sequences-runtime'
import { processSequencesForLead } from '@/lib/sequence-engine'

export const maxDuration = 30

/** Inscreve nas sequências do estágio; se inscreveu, dispara a 1ª etapa como o movimento manual faz. */
async function enrollAndDispatch(created: SiteLeadCreated) {
  // Mesmo caminho de PATCH /api/pipeline-leads/[id]: as travas (descadastro, supressão, janela,
  // bridge) rodam dentro do envio; o cron de 5 min cobre se esta execução morrer.
  const summary = await enrollSiteLeadAndDispatch(created, siteLeadSequencePorts(), leadId => {
    after(async () => {
      try { await processSequencesForLead(leadId) }
      catch (err) { console.error('[site-lead] disparo inicial falhou (cron cobre):', (err as Error)?.message) }
    })
  })
  console.log('[site-lead] sequências do estágio:', JSON.stringify({ total: summary.total, enrolled: summary.enrolled, already: summary.already, blocked: summary.blocked.map(b => b.reason), failed: summary.failed }))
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
  return handleSiteLeadIntake(request, db, process.env, { afterCreate: enrollAndDispatch })
}
