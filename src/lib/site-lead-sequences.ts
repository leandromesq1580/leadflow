/**
 * Inscrição do lead do site nas sequências do estágio de destino.
 *
 * A função SQL `site_lead_intake` (migration 081) insere lead + cartão direto, sem
 * passar pela API de pipeline — por isso nenhuma sequência com gatilho no estágio
 * "Novo lead" era acionada. Aqui reproduzimos o MESMO caminho da API
 * (`autoEnrollByStage`: sequências `enabled` do comprador com `trigger_stage_id` =
 * estágio), com as mesmas travas do banco:
 *
 *  - `ai_sequence_block` (descadastro/STOP, supressão, "já respondeu", fechado,
 *    arquivado, comprador inativo, saiu do estágio) — a mesma função que
 *    `claim_legacy_sequence`/`begin_sequence_batch` usam antes de cada envio;
 *  - `enroll_sequence` (RPC) confere dono do lead e sequência habilitada;
 *  - janela de horário, ritmo por remetente e bridge verificada continuam sendo
 *    aplicados no ENVIO (`begin_sequence_batch`/`verifiedSequenceBridge`), não aqui.
 *
 * Diferença deliberada em relação a `autoEnrollByStage`: NUNCA reativa inscrição
 * existente (status stopped/completed/paused = já foi tratada). Sem segunda inscrição.
 * Esta função só inscreve; quem decide criar lead é o chamador (somente created=true).
 */
export type SiteLeadEnrollContext = { leadId: string; buyerId: string; stageId: string }
export type SiteLeadSequence = { id: string; mode: string | null; ai_config: unknown }

export type SiteLeadSequencePorts = {
  now(): number
  /** Sequências habilitadas do comprador com gatilho neste estágio. */
  sequencesForStage(buyerId: string, stageId: string): Promise<SiteLeadSequence[]>
  /** created_at do lead (do próprio comprador, plataforma site); null se não achar. */
  leadCreatedAt(leadId: string, buyerId: string): Promise<string | null>
  hasEnrollment(sequenceId: string, leadId: string): Promise<boolean>
  firstStepDelayHours(sequenceId: string): Promise<number>
  /** Vencimento da 1ª mensagem de uma sequência IA (config inválida → lança). */
  aiDue(sequence: SiteLeadSequence, now: number): Date
  /** `ai_sequence_block`: motivo do bloqueio ou null. Erro de banco → lança. */
  blockReason(buyerId: string, leadId: string, sequenceId: string, since: string): Promise<string | null>
  /** `enroll_sequence`: lança em erro; `duplicate` quando já existia (23505). */
  enroll(buyerId: string, sequenceId: string, leadId: string, dueIso: string): Promise<{ duplicate: boolean }>
}

export type SiteLeadEnrollSummary = {
  total: number
  enrolled: number
  already: number
  blocked: Array<{ sequenceId: string; reason: string }>
  failed: number
}

export async function enrollSiteLeadInStageSequences(ctx: SiteLeadEnrollContext, ports: SiteLeadSequencePorts): Promise<SiteLeadEnrollSummary> {
  const summary: SiteLeadEnrollSummary = { total: 0, enrolled: 0, already: 0, blocked: [], failed: 0 }
  const sequences = await ports.sequencesForStage(ctx.buyerId, ctx.stageId)
  summary.total = sequences.length
  if (!sequences.length) return summary

  // "Já escreveu": a fronteira é a criação do lead — qualquer mensagem recebida desde
  // então bloqueia (a mesma regra `replied` de ai_sequence_block). Sem created_at, não
  // há fronteira confiável: não inscreve (falha segura).
  const since = await ports.leadCreatedAt(ctx.leadId, ctx.buyerId)
  if (!since) { summary.failed = sequences.length; return summary }

  for (const sequence of sequences) {
    try {
      if (await ports.hasEnrollment(sequence.id, ctx.leadId)) { summary.already++; continue }
      const reason = await ports.blockReason(ctx.buyerId, ctx.leadId, sequence.id, since)
      if (reason) { summary.blocked.push({ sequenceId: sequence.id, reason }); continue }
      const now = ports.now()
      const due = sequence.mode === 'ai_until_reply'
        ? ports.aiDue(sequence, now)
        : new Date(now + (await ports.firstStepDelayHours(sequence.id)) * 3_600_000)
      const result = await ports.enroll(ctx.buyerId, sequence.id, ctx.leadId, due.toISOString())
      if (result.duplicate) summary.already++
      else summary.enrolled++
    } catch {
      // Uma sequência com defeito não impede as outras nem derruba o lead.
      summary.failed++
    }
  }
  return summary
}

/**
 * Inscreve e, se alguma inscrição nasceu, pede o disparo inicial (`dispatch`) — o mesmo
 * que o movimento manual faz com `processSequencesForLead`. `dispatch` é injetado: no
 * app é o processamento real (travas no envio); nos testes é um remetente simulado.
 * Nunca lança por causa do disparo.
 */
export async function enrollSiteLeadAndDispatch(
  ctx: SiteLeadEnrollContext, ports: SiteLeadSequencePorts, dispatch: (leadId: string) => void,
): Promise<SiteLeadEnrollSummary> {
  const summary = await enrollSiteLeadInStageSequences(ctx, ports)
  if (summary.enrolled > 0) {
    try { dispatch(ctx.leadId) } catch { /* o cron de sequências cobre */ }
  }
  return summary
}
