import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { runAutomations } from '@/lib/automation-engine'
import { autoEnrollByStage, cancelEnrollmentsForStage, processSequencesForLead } from '@/lib/sequence-engine'
import { atorDaSessao, podeOperarQuadro, registraMovimento } from '@/lib/pipeline-guard'

import {commercialPhone,consentRows,rollout} from '@/lib/wdt-rollout'
import { followupConfig } from '@/lib/wdt-followup'
import { WDT, SALES, NO_ANSWER } from '@/lib/wdt-voice'

/** PATCH /api/pipeline-leads/[id] — move lead to different stage */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const { stage_id, position, manual_drag_from } = await request.json()
  const db = createAdminClient()

  // 🔒 Trava do incidente 2026-08-14: sessão + dono do quadro (ou admin/agência).
  const ator = await atorDaSessao(db)
  if (!ator) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { data: alvo } = await db.from('pipeline_leads')
    .select('stage_id, pipeline_id, lead_id, pipelines(buyer_id)').eq('id', id).maybeSingle()
  if (!alvo) return NextResponse.json({ error: 'Card não encontrado' }, { status: 404 })
  const donoDoQuadro = (alvo as any).pipelines?.buyer_id as string | undefined
  if (!donoDoQuadro || !(await podeOperarQuadro(db, ator, donoDoQuadro))) {
    return NextResponse.json({ error: 'Sem permissão nesse pipeline' }, { status: 403 })
  }

  // Stage ANTIGO — cancela sequences cujo trigger era ele (lead saiu → não faz mais sentido)
  const prevStageId: string | null = alvo.stage_id || null

  const update: Record<string, unknown> = { moved_at: new Date().toISOString() }
  if (stage_id !== undefined) update.stage_id = stage_id
  if (position !== undefined) update.position = position

  const { phones } = followupConfig(process.env)
  const targeted = phones.length > 0 && stage_id === NO_ANSWER && donoDoQuadro === WDT
    && alvo.pipeline_id === SALES && !ator.memberId && ator.buyerId === WDT && !!manual_drag_from
  if (targeted && (manual_drag_from !== prevStageId || prevStageId === stage_id)) {
    return NextResponse.json({ error: 'Card alterado; recarregue o quadro.' }, { status: 409 })
  }
  if (targeted && rollout(process.env)) {
    try {
      const [row]=await consentRows(db,[alvo.lead_id],process.env)
      const phone=row && commercialPhone(row,process.env,new Date())
      if (phone && !phones.includes(phone)) phones.push(phone)
    } catch { return NextResponse.json({error:'Não foi possível conferir autorização. Card não movido.'},{status:503}) }
  }
  const { data, error } = targeted
    ? await db.rpc('wdt_manual_move', { p_card:id, p_old:prevStageId, p_position:0, p_actor:ator.authUserId, p_phones:phones })
    : await db.from('pipeline_leads').update(update).eq('id', id).select().single()
  if (error) return NextResponse.json({ error: targeted ? 'Falha ao mover o card' : error.message }, { status: 500 })

  if (stage_id && stage_id !== prevStageId) {
    registraMovimento(db, {
      lead_id: data?.lead_id || alvo.lead_id, pipeline_id: data?.pipeline_id || alvo.pipeline_id,
      stage_id, from_pipeline_id: alvo.pipeline_id, from_stage_id: prevStageId,
      action: 'move', via: 'PATCH /api/pipeline-leads/[id]', ator,
    }).catch(() => {})
  }

  // pipeline_leads NAO tem buyer_id — precisa buscar via pipelines.buyer_id.
  // Antes o codigo usava data.buyer_id (undefined) → automations e sequences
  // NUNCA disparavam. Bug silencioso.
  if (stage_id && data?.lead_id && data?.pipeline_id) {
    const { data: pipe } = await db
      .from('pipelines')
      .select('buyer_id')
      .eq('id', data.pipeline_id)
      .maybeSingle()
    const buyerId = pipe?.buyer_id

    // Se o lead foi movido pra um stage do tipo "No Show" (cliente faltou),
    // cancela follow_ups type=meeting com scheduled_at futuro. Sem isso, a
    // automacao 'meeting_before' continua disparando 'Aviso de Reuniao' pra
    // reuniao que ja nao vai acontecer (ex: Rodrigo Teixeira em No Show
    // recebendo aviso de reuniao agendada faz 1 mes).
    const { data: newStage } = await db
      .from('pipeline_stages')
      .select('name')
      .eq('id', stage_id)
      .maybeSingle()
    const stageName = (newStage?.name || '').toLowerCase().trim()
    const isNoShow = stageName.includes('no show') || stageName.includes('noshow') || stageName.includes('no-show')
    if (isNoShow) {
      const nowIso = new Date().toISOString()
      await db
        .from('follow_ups')
        .update({ status: 'no_show', completed_at: nowIso })
        .eq('lead_id', data.lead_id)
        .eq('type', 'meeting')
        .gt('scheduled_at', nowIso)
        .is('completed_at', null)
    }

    if (buyerId && !targeted) {
      runAutomations([buyerId]).catch(err => console.error('[Automation trigger] Error:', err))

      // Cancela sequences ATIVAS cujo trigger era o stage de ONDE o lead saiu
      if (prevStageId && prevStageId !== stage_id) {
        cancelEnrollmentsForStage(data.lead_id, prevStageId, buyerId)
          .catch(err => console.error('[Sequence cancel] Error:', err))
      }

      // Auto-enroll em sequences com trigger_stage_id = stage_id novo.
      // Apos o enroll, processa imediato pra steps com delay=0 ('Imediatamente')
      // dispararem sem esperar o cron de 5min.
      const leadIdForEnroll = data.lead_id
      autoEnrollByStage(leadIdForEnroll, stage_id, buyerId)
        .then(() => processSequencesForLead(leadIdForEnroll))
        .catch(err => console.error('[Sequence autoEnroll/process] Error:', err))
    }
  }

  return NextResponse.json({ entry: data })
}

/** DELETE /api/pipeline-leads/[id] — remove lead from current pipeline (caller usually insere de novo em outra pipeline) */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const db = createAdminClient()

  // 🔒 Trava do incidente 2026-08-14: sessão + dono do quadro (ou admin/agência).
  const ator = await atorDaSessao(db)
  if (!ator) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { data: alvo } = await db.from('pipeline_leads')
    .select('stage_id, pipeline_id, lead_id, pipelines(buyer_id)').eq('id', id).maybeSingle()
  if (!alvo) return NextResponse.json({ success: true }) // já não existe
  const donoDoQuadro = (alvo as any).pipelines?.buyer_id as string | undefined
  if (!donoDoQuadro || !(await podeOperarQuadro(db, ator, donoDoQuadro))) {
    return NextResponse.json({ error: 'Sem permissão nesse pipeline' }, { status: 403 })
  }

  const { error } = await db.from('pipeline_leads').delete().eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  registraMovimento(db, {
    lead_id: alvo.lead_id, pipeline_id: null, stage_id: null,
    from_pipeline_id: alvo.pipeline_id, from_stage_id: alvo.stage_id,
    action: 'remove', via: 'DELETE /api/pipeline-leads/[id]', ator,
  }).catch(() => {})

  return NextResponse.json({ success: true })
}
