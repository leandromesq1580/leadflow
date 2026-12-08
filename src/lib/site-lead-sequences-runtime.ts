import { createAdminClient } from '@/lib/supabase/admin'
import { nextSendAt, validateAIConfig } from '@/lib/ai-sequence-config'
import type { SiteLeadSequencePorts } from '@/lib/site-lead-sequences'

type Db = ReturnType<typeof createAdminClient>

/** Portas reais (Supabase service_role). Nada aqui envia mensagem: só lê e inscreve. */
export function siteLeadSequencePorts(db: Db = createAdminClient()): SiteLeadSequencePorts {
  return {
    now: () => Date.now(),
    sequencesForStage: async (buyerId, stageId) => {
      const { data, error } = await db.from('sequences').select('id, mode, ai_config')
        .eq('buyer_id', buyerId).eq('enabled', true).eq('trigger_stage_id', stageId)
      if (error) throw new Error('sequence_read_failed')
      return data || []
    },
    leadCreatedAt: async (leadId, buyerId) => {
      const { data, error } = await db.from('leads').select('created_at')
        .eq('id', leadId).eq('assigned_to', buyerId).eq('platform', 'site').maybeSingle()
      if (error) throw new Error('lead_read_failed')
      return (data?.created_at as string | undefined) ?? null
    },
    hasEnrollment: async (sequenceId, leadId) => {
      const { data, error } = await db.from('sequence_enrollments').select('id')
        .eq('sequence_id', sequenceId).eq('lead_id', leadId).limit(1)
      if (error) throw new Error('enrollment_read_failed')
      return (data?.length ?? 0) > 0
    },
    firstStepDelayHours: async sequenceId => {
      const { data, error } = await db.from('sequence_steps').select('delay_hours')
        .eq('sequence_id', sequenceId).order('step_order').limit(1).maybeSingle()
      if (error) throw new Error('sequence_step_read_failed')
      return data?.delay_hours || 0
    },
    aiDue: (sequence, now) => {
      const c = validateAIConfig(sequence.ai_config)
      return nextSendAt(new Date(now + c.initial_delay_minutes * 60_000), c)
    },
    blockReason: async (buyerId, leadId, sequenceId, since) => {
      const { data, error } = await db.rpc('ai_sequence_block', { p_buyer: buyerId, p_lead: leadId, p_sequence: sequenceId, p_since: since })
      if (error) throw new Error('block_check_failed')
      return typeof data === 'string' && data ? data : null
    },
    enroll: async (buyerId, sequenceId, leadId, dueIso) => {
      const { error } = await db.rpc('enroll_sequence', { p_buyer: buyerId, p_sequence: sequenceId, p_lead: leadId, p_due: dueIso })
      if (!error) return { duplicate: false }
      if (error.code === '23505') return { duplicate: true }
      throw new Error('enroll_failed')
    },
  }
}
