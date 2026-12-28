'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { DndContext, DragEndEvent, DragOverEvent, PointerSensor, useSensor, useSensors, closestCorners, DragOverlay, DragStartEvent } from '@dnd-kit/core'
import { KanbanColumn } from './kanban-column'
import { useStageActions } from '@/lib/use-stage-actions'
import { LeadCard } from './lead-card'
import { orderPipelineCards } from '@/lib/pipeline-ordering'
import { PipelineDragOrder } from '@/lib/pipeline-drag-order'
import { usePipelineOrder } from '@/lib/use-pipeline-order'
import { PipelineOrderControl } from '@/components/pipeline-order-control'
import { LeadModal } from './lead-modal'
import { useT } from '@/lib/i18n-client'
import { useRealtime } from '@/lib/use-realtime'
import { isStale } from '@/lib/stale-leads'
import Link from 'next/link'

interface Stage { id: string; name: string; color: string; position: number }
interface Pipeline { id: string; name: string; is_default: boolean; stages: Stage[] }
interface PipelineLead {
  id: string; stage_id: string; position: number; moved_at?: string | null
  lead: { id: string; name: string; phone: string; state: string; interest: string; type: string; created_at: string; contract_closed: boolean; email: string; assigned_to_member?: string | null }
  last_follow_up?: { type: string; scheduled_at: string | null; created_at: string } | null
}

export default function PipelinePage() {
  const t = useT()
  const L = (pt: string, en: string, es: string) => t._locale === 'en' ? en : t._locale === 'es' ? es : pt
  const [pipelines, setPipelines] = useState<Pipeline[]>([])
  const [board, setBoard] = useState<{ pipeline: Pipeline | null; leads: PipelineLead[] }>({ pipeline: null, leads: [] })
  const { pipeline: activePipeline, leads } = board
  const setLeads = (update: PipelineLead[] | ((previous: PipelineLead[]) => PipelineLead[])) => {
    setBoard(previous => ({ ...previous, leads: typeof update === 'function' ? update(previous.leads) : update }))
  }
  const [loading, setLoading] = useState(true)
  const [buyerId, setBuyerId] = useState('')
  const [selectedLead, setSelectedLead] = useState<PipelineLead | null>(null)
  const [directLeadId, setDirectLeadId] = useState<string | null>(null)
  const [activeCard, setActiveCard] = useState<PipelineLead | null>(null)
  const [creating, setCreating] = useState(false)
  const [view, setView] = useState<'mine' | 'team'>('mine')
  const [teamLeads, setTeamLeads] = useState<any[]>([])
  const [teamMembers, setTeamMembers] = useState<any[]>([])
  const [isAgency, setIsAgency] = useState(false)
  const [isAdmin, setIsAdmin] = useState(false)
  // Espelho do pipeline de um membro do time
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null)
  const [memberPipeline, setMemberPipeline] = useState<Pipeline | null>(null)
  const order = usePipelineOrder(view === 'team' ? memberPipeline?.id ?? null : activePipeline?.id ?? null)
  const [dragOrder] = useState(() => new PipelineDragOrder())
  const [movePending, setMovePending] = useState(false)
  const ownActions = useStageActions(activePipeline?.id ?? null)
  const memberActions = useStageActions(view === 'team' ? memberPipeline?.id ?? null : null)
  const [memberLeads, setMemberLeads] = useState<PipelineLead[]>([])
  const [memberHasOwn, setMemberHasOwn] = useState(true)
  const [loadingMember, setLoadingMember] = useState(false)
  const [search, setSearch] = useState('')
  const [filterStage, setFilterStage] = useState('')
  const [filterDate, setFilterDate] = useState('')
  const [filterDateFrom, setFilterDateFrom] = useState('')
  const [filterDateTo, setFilterDateTo] = useState('')
  const [closedOnly, setClosedOnly] = useState(false)
  const [staleOnly, setStaleOnly] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [pendingPipelineId, setPendingPipelineId] = useState<string | null>(null)
  const [selectionGeneration, setSelectionGeneration] = useState(0)
  const selectionGenerationRef = useRef(0)
  const memberRequest = useRef(0)
  const pipelineRequest = useRef<{ pipelineId: string; selecting: boolean } | null>(null)
  const committedPipelineId = useRef(activePipeline?.id ?? null)

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  )

  useEffect(() => {
    // Check for ?lead=X in URL — abre o lead direto
    const params = new URLSearchParams(window.location.search)
    const urlLead = params.get('lead')
    if (urlLead) setDirectLeadId(urlLead)

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
    const ref = supabaseUrl.replace('https://', '').split('.')[0]
    const cookie = document.cookie.split('; ').find(c => c.startsWith(`sb-${ref}-auth-token=`))
    if (cookie) {
      try {
        const token = JSON.parse(atob(decodeURIComponent(cookie.substring(cookie.indexOf('=') + 1))))
        const payload = JSON.parse(atob(token.access_token.split('.')[1]))
        fetchBuyer(payload.sub)
      } catch {}
    }
  }, [])

  async function fetchBuyer(authId: string) {
    const r = await fetch(`/api/settings?auth_user_id=${authId}`)
    const buyer = await r.json()
    setBuyerId(buyer.id)
    setIsAgency(buyer.is_agency || false)
    setIsAdmin(buyer.is_admin === true)
    loadPipelines(buyer.id)
    if (buyer.is_agency) loadTeamData(buyer.id)
  }

  async function loadTeamData(bid: string) {
    const [membersRes, leadsRes] = await Promise.all([
      fetch(`/api/team/members?auth_user_id=&buyer_id=${bid}`),
      fetch(`/api/team/leads?buyer_id=${bid}`),
    ])
    const membersData = await membersRes.json()
    const leadsData = await leadsRes.json()
    const members = membersData.members || []
    setTeamMembers(members)
    setTeamLeads(leadsData.leads || [])
    return { members }
  }

  async function loadMemberPipeline(memberId: string) {
    const requestId = ++memberRequest.current
    setLoadingMember(true)
    try {
      const r = await fetch(`/api/team/member-pipeline?member_id=${memberId}`, { cache: 'no-store' })
      if (!r.ok) throw new Error('Pipeline load failed')
      const d = await r.json()
      if (!d.pipeline || !Array.isArray(d.leads)) throw new Error('Pipeline load failed')
      if (requestId !== memberRequest.current) return
      // Commit identity and cards together; never label the previous member's cards as a new member.
      setSelectedMemberId(memberId)
      setMemberPipeline(d.pipeline)
      setMemberLeads(d.leads)
      setMemberHasOwn(d.member?.has_own_pipeline !== false)
      setLoadError(false)
    } catch {
      if (requestId === memberRequest.current) setLoadError(true)
    } finally {
      if (requestId === memberRequest.current) setLoadingMember(false)
    }
  }

  async function loadPipelines(bid: string) {
    setLoading(true)
    const r = await fetch(`/api/pipelines?buyer_id=${bid}`)
    const d = await r.json()
    const pipes = d.pipelines || []
    setPipelines(pipes)

    if (pipes.length > 0) {
      const requested = new URLSearchParams(window.location.search).get('pipeline')
      const active = pipes.find((p: Pipeline) => p.id === requested) || pipes.find((p: Pipeline) => p.is_default) || pipes[0]
      await loadLeads(active, true)
    }
    setLoading(false)
  }

  const loadLeads = useCallback(async function loadLeads(pipeline: Pipeline, selecting = false) {
    const readVersion = dragOrder.requestVersion()
    if (!dragOrder.accept(readVersion)) return
    // Poll/realtime/modal callbacks from the old board cannot cancel a selection
    // or switch back after it commits. Explicit selections always start a new token,
    // including A -> B -> A -> B: comparing pipeline IDs alone is not sufficient.
    const previous = pipelineRequest.current
    if (!selecting && previous && (previous.selecting || previous.pipelineId !== pipeline.id)) return
    const request = { pipelineId: pipeline.id, selecting }
    pipelineRequest.current = request
    if (selecting) {
      // Invalidate even a pointer-down that has not activated its sensor yet.
      setSelectionGeneration(++selectionGenerationRef.current)
      setPendingPipelineId(pipeline.id)
    }
    try {
      const r = await fetch(`/api/pipelines/${pipeline.id}/leads`, { cache: 'no-store' })
      if (!r.ok) throw new Error('Pipeline load failed')
      const d = await r.json()
      if (!Array.isArray(d.leads)) throw new Error('Pipeline load failed')
      if (request !== pipelineRequest.current) return
      if (!dragOrder.accept(readVersion)) {
        // A read begun before/during drag can never restore a deliberately moved stage.
        if (!dragOrder.active) void loadLeads(pipeline, selecting)
        return
      }
      request.selecting = false
      committedPipelineId.current = pipeline.id
      // One state update keeps the column identity and its cards indivisible.
      setBoard({ pipeline, leads: d.leads })
      setPendingPipelineId(null)
      setLoadError(false)
    } catch {
      if (request === pipelineRequest.current) {
        request.selecting = false
        request.pipelineId = committedPipelineId.current ?? pipeline.id
        setPendingPipelineId(null)
        setLoadError(true)
      }
    }
  }, [dragOrder])

  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({})
  async function loadUnreadCounts() {
    if (!buyerId) return
    const r = await fetch(`/api/whatsapp/unread?buyer_id=${buyerId}`)
    if (r.ok) {
      const d = await r.json()
      setUnreadCounts(d.counts || {})
    }
  }
  useEffect(() => {
    if (!buyerId) return
    loadUnreadCounts()
    // Poll a cada 5s pra atualizar badges em tempo real
    const interval = setInterval(loadUnreadCounts, 5000)
    // Reage quando user marca msg como lida (evento global)
    const onWaChanged = () => loadUnreadCounts()
    if (typeof window !== 'undefined') window.addEventListener('wa-unread-changed', onWaChanged)
    return () => {
      clearInterval(interval)
      if (typeof window !== 'undefined') window.removeEventListener('wa-unread-changed', onWaChanged)
    }
  }, [buyerId])

  // Quando fecha modal, refresh imediato das badges (caso user leu msgs)
  useEffect(() => {
    if (!selectedLead && buyerId) {
      loadUnreadCounts()
    }
  }, [selectedLead, buyerId])

  // Fallback poll longo (60s) caso Realtime nao esteja ativo
  useEffect(() => {
    if (!activePipeline || view !== 'mine') return
    const iv = setInterval(() => {
      if (activeCard || selectedLead) return
      loadLeads(activePipeline)
    }, 60000)
    return () => clearInterval(iv)
  }, [activePipeline, view, activeCard, selectedLead, loadLeads])

  // Realtime: quando entra lead novo NA pipeline (INSERT em pipeline_leads),
  // recarrega imediatamente — nao precisa F5
  useRealtime(
    'pipeline_leads',
    'INSERT',
    activePipeline?.id && view === 'mine' ? `pipeline_id=eq.${activePipeline.id}` : null,
    () => {
      if (!activeCard && !selectedLead && activePipeline) loadLeads(activePipeline)
    },
  )

  // Realtime: quando um pipeline_lead existente muda stage (drag-drop de OUTRO agente),
  // recarrega tambem
  useRealtime(
    'pipeline_leads',
    'UPDATE',
    activePipeline?.id && view === 'mine' ? `pipeline_id=eq.${activePipeline.id}` : null,
    () => {
      if (!activeCard && !selectedLead && activePipeline) loadLeads(activePipeline)
    },
  )

  async function createPipeline() {
    setCreating(true)
    // 1º pipeline ("Vendas"): popula com os leads existentes (o usuário quer
    // ver os leads dele de cara). Pipelines ADICIONAIS (criados em Configurações)
    // perguntam antes de popular.
    await fetch('/api/pipelines', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ buyer_id: buyerId, name: 'Vendas', populate_existing: true }),
    })
    loadPipelines(buyerId)
    setCreating(false)
  }

  const filteredLeads = leads.filter(l => {
    if (search) {
      const q = search.toLowerCase()
      if (!l.lead.name.toLowerCase().includes(q) && !l.lead.email?.toLowerCase().includes(q) && !l.lead.phone?.includes(q)) return false
    }
    if (filterStage && l.stage_id !== filterStage) return false
    if (closedOnly && !l.lead.contract_closed) return false
    if (staleOnly) {
      if (l.lead.contract_closed) return false
      // Considera ultima atividade (move OR follow-up) — bate com o badge do card
      if (!isStale([l.moved_at, l.last_follow_up?.scheduled_at, l.last_follow_up?.created_at], 'alert')) return false
    }
    if (filterDate || filterDateFrom || filterDateTo) {
      const created = new Date(l.lead.created_at)
      const createdMs = created.getTime()
      const now = new Date()
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      const endOfToday = startOfToday + 86400000 - 1

      if (filterDate === 'today' && (createdMs < startOfToday || createdMs > endOfToday)) return false
      if (filterDate === 'yesterday') {
        const yStart = startOfToday - 86400000
        const yEnd = startOfToday - 1
        if (createdMs < yStart || createdMs > yEnd) return false
      }
      if (filterDate === '7d' && now.getTime() - createdMs > 7 * 86400000) return false
      if (filterDate === '30d' && now.getTime() - createdMs > 30 * 86400000) return false
      if (filterDate === '90d' && now.getTime() - createdMs > 90 * 86400000) return false
      if (filterDate === 'this_month') {
        const mStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
        if (createdMs < mStart) return false
      }
      if (filterDate === 'last_month') {
        const mStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime()
        const mEnd = new Date(now.getFullYear(), now.getMonth(), 1).getTime() - 1
        if (createdMs < mStart || createdMs > mEnd) return false
      }
      if (filterDate === 'custom') {
        if (filterDateFrom) {
          const from = new Date(filterDateFrom + 'T00:00:00').getTime()
          if (createdMs < from) return false
        }
        if (filterDateTo) {
          const to = new Date(filterDateTo + 'T23:59:59').getTime()
          if (createdMs > to) return false
        }
      }
    }
    return true
  })

  const hasFilters = !!(search || filterStage || filterDate || filterDateFrom || filterDateTo || closedOnly || staleOnly)
  const staleCount = leads.filter(l => {
    if (l.lead.contract_closed) return false
    return isStale([l.moved_at, l.last_follow_up?.scheduled_at, l.last_follow_up?.created_at], 'alert')
  }).length

  const getStageLeads = useCallback((stageId: string) => {
    const cards = filteredLeads.filter(l => l.stage_id === stageId)
    return dragOrder.sort(cards) ?? orderPipelineCards(cards, order.effectiveMode, order.dates)
  }, [filteredLeads, dragOrder, order.effectiveMode, order.dates])

  function handleDragStart(event: DragStartEvent) {
    const item = leads.find(l => l.id === event.active.id)
    // Refs close the pre-render gap; state/generation reject callbacks retained
    // by an old sensor even if the selected board has already finished loading.
    if (!item || movePending || pendingPipelineId || pipelineRequest.current?.selecting
      || selectionGeneration !== selectionGenerationRef.current) return
    dragOrder.start(orderPipelineCards(filteredLeads, order.effectiveMode, order.dates))
    setActiveCard(item)
  }

  function handleDragOver(event: DragOverEvent) {
    if (movePending || !activeCard) return
    const { active, over } = event
    if (!over) return
    const activeItem = leads.find(l => l.id === active.id)
    if (!activeItem) return
    let targetStageId: string | null = null
    const stage = activePipeline?.stages.find(s => s.id === over.id)
    if (stage) {
      targetStageId = stage.id
    } else {
      const overItem = leads.find(l => l.id === over.id)
      if (overItem) targetStageId = overItem.stage_id
    }
    if (targetStageId && targetStageId !== activeItem.stage_id) {
      setLeads(prev => prev.map(l => l.id === activeItem.id ? { ...l, stage_id: targetStageId! } : l))
    }
  }

  function handleDragCancel() {
    if (movePending) return
    if (activeCard) setLeads(prev => prev.map(l => l.id === activeCard.id ? { ...l, stage_id: activeCard.stage_id } : l))
    const refresh = dragOrder.release()
    setActiveCard(null)
    if (refresh && activePipeline) void loadLeads(activePipeline)
  }

  async function handleDragEnd(event: DragEndEvent) {
    if (movePending) return
    const item = leads.find(l => l.id === event.active.id)
    if (!event.over || !item || !activeCard || item.stage_id === activeCard.stage_id) { handleDragCancel(); return }
    const original = activeCard
    setActiveCard(null)
    setMovePending(true)
    try {
      const response = await fetch(`/api/pipeline-leads/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage_id: item.stage_id, position: 0, manual_drag_from: original.stage_id }),
      })
      if (!response.ok) throw new Error('Move failed')
    } catch {
      setLeads(prev => prev.map(l => l.id === original.id ? { ...l, stage_id: original.stage_id } : l))
      setLoadError(true)
    } finally {
      // Do not apply deferred payloads: they precede the completed PATCH.
      dragOrder.release()
      setMovePending(false)
      if (activePipeline) void loadLeads(activePipeline)
    }
  }

  // Empty state — no pipelines
  if (!loading && pipelines.length === 0) {
    return (
      <div className="flex items-center justify-center min-h-[70vh]">
        <div className="text-center max-w-sm">
          <div className="w-20 h-20 rounded-2xl flex items-center justify-center mx-auto mb-6"
            style={{ background: 'linear-gradient(135deg, #eef2ff, #e0e7ff)' }}>
            <span className="text-[36px]">📋</span>
          </div>
          <h1 className="text-[24px] font-extrabold mb-2" style={{ color: 'var(--fg)' }}>{L('Funil de vendas', 'Sales pipeline', 'Flujo de ventas')}</h1>
          <p className="text-[14px] mb-8 leading-relaxed" style={{ color: 'var(--fg-muted)' }}>
            {L('Gerencie seus leads visualmente com Kanban.', 'Manage your leads visually with Kanban.', 'Gestiona tus leads visualmente con Kanban.')}<br/>{L('Arraste entre estagios conforme avanca a venda.', 'Drag between stages as the sale moves forward.', 'Arrastra entre etapas a medida que avanza la venta.')}
          </p>
          <button onClick={createPipeline} disabled={creating}
            className="px-8 py-3.5 rounded-xl text-[14px] font-bold text-white disabled:opacity-50 transition-all hover:shadow-lg"
            style={{ background: 'linear-gradient(135deg, var(--accent), #8b5cf6)', boxShadow: '0 4px 14px rgba(124,58,237,0.3)' }}>
            {creating ? L('Criando...', 'Creating...', 'Creando...') : L('Criar meu funil', 'Create my pipeline', 'Crear mi flujo de ventas')}
          </button>
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[70vh]">
        <div className="w-10 h-10 rounded-full border-2 border-t-transparent animate-spin" style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }} />
      </div>
    )
  }

  const totalLeads = leads.length
  const closedLeads = leads.filter(l => l.lead.contract_closed).length

  return (
    <div>
      {loadError && <p role="alert" className="mb-4 text-sm" style={{ color: 'var(--fg-muted)' }}>
        {L('Não foi possível atualizar o funil. Os cards anteriores foram mantidos. Tente novamente.', 'Could not refresh the pipeline. Previous cards were kept. Please try again.', 'No se pudo actualizar el embudo. Se conservaron las tarjetas anteriores. Inténtalo de nuevo.')}
        {view === 'mine' && <button className="ml-2 underline" onClick={() => {
          const pipeline = activePipeline || pipelines.find(p => p.is_default) || pipelines[0]
          if (pipeline) loadLeads(pipeline, true)
        }}>{L('Tentar novamente', 'Try again', 'Intentar de nuevo')}</button>}
      </p>}
      {/* Header */}
      {pendingPipelineId && <p role="status" className="mb-4 text-sm" style={{ color: 'var(--fg-muted)' }}>
        {L('Carregando funil… Exibindo:', 'Loading pipeline… Showing:', 'Cargando embudo… Mostrando:')} {activePipeline?.name || '—'}
      </p>}
      <div className="flex items-center justify-between mb-6">
        <div>
          <div className="flex items-center gap-3 mb-1">
            <h1 className="text-[24px] font-extrabold" style={{ color: 'var(--fg)' }}>{t.sidebar.pipeline}</h1>
            {pipelines.length > 1 && (
              <select disabled={!!activeCard || movePending} value={pendingPipelineId ?? activePipeline?.id ?? ''} onChange={e => {
                const p = pipelines.find(pp => pp.id === e.target.value)
                if (p) loadLeads(p, true)
              }}
                className="px-3 py-1.5 rounded-lg text-[13px] font-semibold cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-200"
                style={{ border: '1px solid var(--border)', color: 'var(--fg)', background: 'var(--bg-card)' }}>
                {pipelines.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            )}
          </div>
          <div className="flex items-center gap-4">
            <span className="text-[12px] font-semibold" style={{ color: 'var(--fg-muted)' }}>
              {totalLeads} leads
            </span>
            {closedLeads > 0 && (
              <span className="text-[12px] font-bold px-2 py-0.5 rounded-md" style={{ background: 'var(--ok-line)', color: '#15803d' }}>
                {closedLeads} {L('fechados', 'closed', 'cerrados')}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/dashboard/pipeline/archived"
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-[12px] font-bold transition-all hover:shadow-sm"
            style={{ background: 'var(--bg-card)', color: 'var(--fg-secondary)', border: '1px solid var(--border)' }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="4" width="20" height="5" rx="1" />
              <path d="M4 9v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9" />
              <path d="M10 13h4" />
            </svg>
            {L('Arquivados', 'Archived', 'Archivados')}
          </Link>
          <Link href="/dashboard/pipeline/settings"
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-[12px] font-bold transition-all hover:shadow-sm"
            style={{ background: 'var(--bg-card)', color: 'var(--fg-secondary)', border: '1px solid var(--border)' }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 3v18M3 12h18"/></svg>
            {t.pipeline.manage}
          </Link>
        </div>
      </div>

      {/* View toggle (agency only) */}
      {isAgency && (
        <div className="flex gap-1 p-1 rounded-xl mb-5" style={{ background: 'var(--bg-soft)', display: 'inline-flex' }}>
          <button onClick={() => setView('mine')}
            className="px-5 py-2 rounded-lg text-[12px] font-bold transition-all"
            style={{ background: view === 'mine' ? 'var(--bg-card)' : 'transparent', color: view === 'mine' ? 'var(--accent)' : '#94a3b8',
              boxShadow: view === 'mine' ? '0 1px 4px rgba(0,0,0,0.06)' : 'none' }}>
            {t.pipeline.viewMine}
          </button>
          <button onClick={async () => {
              setView('team')
              const res = buyerId ? await loadTeamData(buyerId) : { members: teamMembers }
              // Auto-select primeiro membro ativo, se nenhum selecionado
              if (!selectedMemberId) {
                const first = (res.members || []).find((m: any) => m.is_active)
                if (first) loadMemberPipeline(first.id)
              }
            }}
            className="px-5 py-2 rounded-lg text-[12px] font-bold transition-all"
            style={{ background: view === 'team' ? 'var(--bg-card)' : 'transparent', color: view === 'team' ? 'var(--accent)' : '#94a3b8',
              boxShadow: view === 'team' ? '0 1px 4px rgba(0,0,0,0.06)' : 'none' }}>
            {t.pipeline.viewTeam} ({teamMembers.filter(m => m.is_active).length})
          </button>
        </div>
      )}

      {/* Team view — espelho do pipeline do membro selecionado */}
      {view === 'team' && isAgency && (
        <div className="mb-6">
          {/* Tabs dos membros e ordenação compartilham a linha quando couber. */}
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto pb-2">
            {teamMembers.filter(m => m.is_active).map(member => {
              const mLeadsCount = teamLeads.filter((l: any) => l.assigned_to_member === member.id).length
              const isSelected = selectedMemberId === member.id
              return (
                <button
                  key={member.id}
                  onClick={() => loadMemberPipeline(member.id)}
                  className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl transition-all flex-shrink-0"
                  style={{
                    background: isSelected ? 'var(--bg-card)' : 'transparent',
                    border: isSelected ? '1px solid var(--accent)' : '1px solid var(--border)',
                    boxShadow: isSelected ? '0 2px 8px rgba(124,58,237,0.15)' : 'none',
                  }}>
                  <div className="w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold text-white"
                    style={{ background: isSelected ? 'var(--accent)' : '#94a3b8' }}>
                    {member.name.charAt(0).toUpperCase()}
                  </div>
                  <div className="text-left">
                    <p className="text-[12px] font-bold" style={{ color: isSelected ? 'var(--fg)' : 'var(--fg-secondary)' }}>
                      {member.name}
                    </p>
                    <p className="text-[10px]" style={{ color: 'var(--fg-muted)' }}>{mLeadsCount} leads</p>
                  </div>
                </button>
              )
            })}
            {teamMembers.filter(m => m.is_active).length === 0 && (
              <p className="text-[12px] px-4 py-3" style={{ color: 'var(--fg-muted)' }}>
                {L('Nenhum membro ativo.', 'No active members.', 'Ningún miembro activo.')} <Link href="/dashboard/team" className="font-bold" style={{ color: 'var(--accent)' }}>{L('Adicionar membro →', 'Add member →', 'Agregar miembro →')}</Link>
              </p>
            )}
          </div>
          <PipelineOrderControl order={order} locale={t._locale} />
          </div>

          {/* Pipeline espelhado do membro */}
          {!selectedMemberId ? (
            <div className="rounded-xl py-16 text-center" style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}>
              <p className="text-[32px] mb-2">👥</p>
              <p className="text-[14px] font-bold" style={{ color: 'var(--fg)' }}>{L('Selecione um membro do time', 'Select a team member', 'Selecciona un miembro del equipo')}</p>
              <p className="text-[12px] mt-1" style={{ color: 'var(--fg-muted)' }}>{L('Você verá o funil completo dele — mesmas colunas e mesmos leads.', "You'll see their full pipeline — same columns, same leads.", 'Verás su flujo de ventas completo: las mismas columnas y los mismos prospectos.')}</p>
            </div>
          ) : loadingMember ? (
            <div className="rounded-xl py-16 text-center" style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}>
              <p className="text-[12px]" style={{ color: 'var(--fg-muted)' }}>{L('Carregando funil...', 'Loading pipeline...', 'Cargando flujo de ventas...')}</p>
            </div>
          ) : !memberPipeline ? (
            <div className="rounded-xl py-16 text-center" style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}>
              <p className="text-[12px]" style={{ color: 'var(--fg-muted)' }}>{L('Esse membro ainda não tem um funil.', "This member doesn't have a pipeline yet.", 'Este miembro aún no tiene un flujo de ventas.')}</p>
            </div>
          ) : (
            <>
              {!memberHasOwn && (
                <div className="mb-3 rounded-xl px-4 py-2.5 flex items-center gap-2"
                  style={{ background: 'var(--warn-line)', border: '1px solid #fde68a' }}>
                  <span className="text-[14px]">ℹ️</span>
                  <p className="text-[12px]" style={{ color: '#92400e' }}>
                    {L('Esse membro ainda não tem conta própria — você está vendo os leads atribuídos a ele. Quando ele se cadastrar em lead4producers.com com o email ',
                      "This member doesn't have their own account yet — you're seeing the leads assigned to them. Once they sign up at lead4producers.com with the email ",
                      'Este miembro aún no tiene cuenta propia — estás viendo los leads asignados a él. Cuando se registre en lead4producers.com con el email ')}
                    <strong>{teamMembers.find(m => m.id === selectedMemberId)?.email}</strong>
                    {L(', o funil dele aparecerá aqui.', ', their pipeline will show up here.', ', su flujo de ventas aparecerá aquí.')}
                  </p>
                </div>
              )}
              <div className="overflow-x-auto pb-4">
                <div className="flex gap-4" style={{ minWidth: (memberPipeline.stages.length || 1) * 306 }}>
                  {memberPipeline.stages.map(stage => (
                    <KanbanColumn
                      canAssignAsNew={isAdmin}
                      key={stage.id}
                      stage={stage}
                      actions={memberActions}
                      returnTo={`/dashboard/pipeline?pipeline=${memberPipeline.id}`}
                      items={orderPipelineCards(memberLeads.filter(l => l.stage_id === stage.id), order.effectiveMode, order.dates) as any}
                      onLeadClick={(item) => setSelectedLead(item as any)}
                      unreadCounts={unreadCounts}
                      teamMembers={isAgency ? teamMembers : undefined}
                      viewedMemberId={selectedMemberId}
                      onAssigned={() => {
                        if (selectedMemberId) loadMemberPipeline(selectedMemberId)
                        if (activePipeline) loadLeads(activePipeline)
                        loadTeamData(buyerId)
                      }}
                      onArchived={() => selectedMemberId && loadMemberPipeline(selectedMemberId)}
                    />
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {view === 'mine' && <>
      {/* Filters */}
      <div className="rounded-xl mb-5" style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <button onClick={() => setShowFilters(!showFilters)}
            className="flex items-center gap-2 text-[12px] font-bold" style={{ color: showFilters ? 'var(--accent)' : 'var(--fg-muted)' }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/></svg>
            {t.pipeline.filters}
            {hasFilters && <span className="w-2 h-2 rounded-full" style={{ background: 'var(--accent)' }} />}
          </button>
          <PipelineOrderControl order={order} locale={t._locale} disabled={!!activeCard || movePending} />
          </div>
          <div className="flex items-center gap-3">
            {hasFilters && (
              <button onClick={() => { setSearch(''); setFilterStage(''); setFilterDate(''); setFilterDateFrom(''); setFilterDateTo(''); setClosedOnly(false); setStaleOnly(false) }}
                className="text-[11px] font-semibold flex items-center gap-1" style={{ color: '#ef4444' }}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
                {t.pipeline.clearFilters}
              </button>
            )}
            <span className="text-[11px] font-semibold" style={{ color: 'var(--fg-muted)' }}>
              {filteredLeads.length}/{leads.length} {t.pipeline.leadsCount}
            </span>
          </div>
        </div>

        {showFilters && (
          <div className="px-4 pb-4 pt-1 flex flex-wrap gap-3 items-end" style={{ borderTop: '1px solid var(--bg-soft)' }}>
            <div className="flex-1 min-w-[180px]">
              <label className="block text-[10px] font-bold uppercase tracking-wider mb-1" style={{ color: '#c0c8d4' }}>{t.common.search}</label>
              <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder={t.pipeline.searchPlaceholder}
                className="w-full px-3 py-2 rounded-lg text-[12px] focus:outline-none focus:ring-2 focus:ring-indigo-200"
                style={{ background: 'var(--bg)', border: '1px solid var(--border)' }} />
            </div>
            <div className="min-w-[140px]">
              <label className="block text-[10px] font-bold uppercase tracking-wider mb-1" style={{ color: '#c0c8d4' }}>{t.pipeline.stage}</label>
              <select value={filterStage} onChange={e => setFilterStage(e.target.value)}
                className="w-full px-3 py-2 rounded-lg text-[12px] focus:outline-none focus:ring-2 focus:ring-indigo-200 cursor-pointer"
                style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--fg)' }}>
                <option value="">{t.pipeline.all}</option>
                {activePipeline?.stages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <div className="min-w-[160px]">
              <label className="block text-[10px] font-bold uppercase tracking-wider mb-1" style={{ color: '#c0c8d4' }}>{t.pipeline.arrivalDate}</label>
              <select value={filterDate} onChange={e => {
                setFilterDate(e.target.value)
                if (e.target.value !== 'custom') { setFilterDateFrom(''); setFilterDateTo('') }
              }}
                className="w-full px-3 py-2 rounded-lg text-[12px] focus:outline-none focus:ring-2 focus:ring-indigo-200 cursor-pointer"
                style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--fg)' }}>
                <option value="">{t.pipeline.all}</option>
                <option value="today">{t.pipeline.today}</option>
                <option value="yesterday">{t.pipeline.yesterday}</option>
                <option value="7d">{t.pipeline.last7days}</option>
                <option value="30d">{t.pipeline.last30days}</option>
                <option value="90d">{t.pipeline.last90days}</option>
                <option value="this_month">{t.pipeline.thisMonth}</option>
                <option value="last_month">{t.pipeline.lastMonth}</option>
                <option value="custom">📅 {t.pipeline.custom}</option>
              </select>
            </div>
            {filterDate === 'custom' && (
              <div className="flex items-end gap-2">
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider mb-1" style={{ color: '#c0c8d4' }}>{L('De', 'From', 'Desde')}</label>
                  <input type="date" value={filterDateFrom} onChange={e => setFilterDateFrom(e.target.value)}
                    className="px-3 py-2 rounded-lg text-[12px] focus:outline-none focus:ring-2 focus:ring-indigo-200"
                    style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--fg)' }} />
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider mb-1" style={{ color: '#c0c8d4' }}>{L('Até', 'To', 'Hasta')}</label>
                  <input type="date" value={filterDateTo} onChange={e => setFilterDateTo(e.target.value)}
                    className="px-3 py-2 rounded-lg text-[12px] focus:outline-none focus:ring-2 focus:ring-indigo-200"
                    style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--fg)' }} />
                </div>
              </div>
            )}
            <label className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer"
              style={{ background: closedOnly ? 'var(--ok-soft)' : 'var(--bg)', border: `1px solid ${closedOnly ? '#86efac' : 'var(--border)'}` }}>
              <input type="checkbox" checked={closedOnly} onChange={e => setClosedOnly(e.target.checked)}
                className="w-3.5 h-3.5 rounded accent-green-500" />
              <span className="text-[11px] font-bold" style={{ color: closedOnly ? '#15803d' : 'var(--fg-muted)' }}>{L('Fechados', 'Closed', 'Cerrados')}</span>
            </label>
            <label className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer"
              style={{ background: staleOnly ? '#fff7ed' : 'var(--bg)', border: `1px solid ${staleOnly ? '#fed7aa' : 'var(--border)'}` }}>
              <input type="checkbox" checked={staleOnly} onChange={e => setStaleOnly(e.target.checked)}
                className="w-3.5 h-3.5 rounded accent-orange-500" />
              <span className="text-[11px] font-bold" style={{ color: staleOnly ? '#ea580c' : 'var(--fg-muted)' }}>{L('⚠️ Parados 3+ dias', '⚠️ Stale 3+ days', '⚠️ Parados 3+ días')}</span>
            </label>
          </div>
        )}
      </div>

      {/* Kanban Board */}
      <div className="overflow-auto pb-2 -mx-4 px-4" style={{ scrollbarWidth: 'thin', height: 'calc(100vh - 260px)', minHeight: 500 }}>
        <DndContext
          key={`${activePipeline?.id}:${selectionGeneration}:${pendingPipelineId ?? ''}`}
          sensors={sensors}
          collisionDetection={closestCorners}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <div className="flex gap-4" style={{ minWidth: (activePipeline?.stages.length || 1) * 306 }}>
            {activePipeline?.stages.map(stage => (
              <KanbanColumn
                canAssignAsNew={isAdmin}
                key={stage.id}
                stage={stage}
                actions={ownActions}
                returnTo={`/dashboard/pipeline?pipeline=${activePipeline.id}`}
                items={getStageLeads(stage.id)}
                onLeadClick={(item) => setSelectedLead(item)}
                unreadCounts={unreadCounts}
                teamMembers={isAgency ? teamMembers : undefined}
                onAssigned={() => activePipeline && loadLeads(activePipeline)}
                onArchived={() => activePipeline && loadLeads(activePipeline)}
              />
            ))}
          </div>

          <DragOverlay dropAnimation={null}>
            {activeCard && (
              <div style={{ width: 274, transform: 'rotate(2deg)' }}>
                <LeadCard pipelineLeadId={activeCard.id} lead={activeCard.lead} movedAt={activeCard.moved_at} lastFollowUp={activeCard.last_follow_up} onClick={() => {}} />
              </div>
            )}
          </DragOverlay>
        </DndContext>
      </div>

      </>}

      {/* Lead Modal — via click no card OU ?lead=X na URL */}
      {(selectedLead || directLeadId) && buyerId && (
        <LeadModal
          leadId={selectedLead?.lead.id || directLeadId!}
          buyerId={buyerId}
          onClose={() => {
            setSelectedLead(null)
            setDirectLeadId(null)
            // Clean URL param
            if (directLeadId) {
              const url = new URL(window.location.href)
              url.searchParams.delete('lead')
              window.history.replaceState({}, '', url.toString())
            }
          }}
          onSaved={() => {
            setSelectedLead(null)
            setDirectLeadId(null)
            if (activePipeline) loadLeads(activePipeline)
            if (isAgency) loadTeamData(buyerId)
          }}
        />
      )}
    </div>
  )
}
