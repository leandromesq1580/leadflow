import { createAdminClient } from '@/lib/supabase/admin'
import { handleSiteLeadIntake } from '@/lib/site-lead-intake'

export const maxDuration = 30

/**
 * POST /api/webhook/site-lead — entrada dos leads do site wdtagencia.digital/vendedor.
 * Autenticado por `x-intake-secret` (SITE_LEAD_INTAKE_SECRET). Body:
 * { nome, whatsapp (E.164), empresa, pagina, recebido, idem }.
 * Cria lead + cartão em Vendas → "Novo lead" do Leandro. Resposta { ok, lead_id }.
 */
export async function POST(request: Request) {
  // Cliente criado só depois da autenticação: sem segredo válido nada toca o banco.
  const db = { rpc: (fn: string, args: Record<string, unknown>) => createAdminClient().rpc(fn, args) }
  return handleSiteLeadIntake(request, db, process.env)
}
