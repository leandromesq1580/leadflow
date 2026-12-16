import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { handleSiteLeadIntake, type IntakeDb, type SiteLeadCreated } from '../src/lib/site-lead-intake'
import {
  enrollSiteLeadAndDispatch, enrollSiteLeadInStageSequences,
  type SiteLeadSequence, type SiteLeadSequencePorts,
} from '../src/lib/site-lead-sequences'
import { nextSendAt, validateAIConfig } from '../src/lib/ai-sequence-config'
import { fixture, uuid } from './admin-new-lead-assignment-fixture'

// Regressão 08/12: lead do formulário do site entrava em "Novo lead" mas não era inscrito na
// sequência do estágio (a função SQL site_lead_intake insere direto, sem passar pela API de pipeline).
// Aqui: SQL REAL (migrations 052–073 + 081 em PGlite) e remetente SIMULADO. Nada sai pela rede.

const SECRET = 'x'.repeat(40)
const BUYER = uuid(1) // conta admin dona do funil de vendas (fixture)
const PIPE = uuid(21)
const STAGE = uuid(31) // "New" = estágio de destino do formulário
const OTHER_STAGE = uuid(36)
const ENV = {
  SITE_LEAD_INTAKE_SECRET: SECRET,
  SITE_LEAD_INTAKE_BUYER_ID: BUYER, SITE_LEAD_INTAKE_PIPELINE_ID: PIPE, SITE_LEAD_INTAKE_STAGE_ID: STAGE,
}
const req = (n: number, extra: Record<string, unknown> = {}) => new Request('http://x/api/webhook/site-lead', {
  method: 'POST', headers: { 'x-intake-secret': SECRET },
  body: JSON.stringify({ nome: 'Fulano', whatsapp: `+1555000${String(1000 + n)}`, empresa: 'ACME', pagina: '/vendedor', recebido: '2026-12-08T04:45:00Z', idem: `k${n}`, ...extra }),
})
const AI_CONFIG = {
  goal: 'call', brief: 'x', presentation: '', instructions: '', initial_delay_minutes: 30, repeat_minutes: 1440, timezone: 'America/New_York',
  days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '23:59', stop_on_stage_exit: true, booking_url: '',
}

/** Portas contra o PGlite: leituras equivalentes às do runtime; escrita pelas RPCs REAIS. */
function pgPorts(db: PGlite): SiteLeadSequencePorts {
  const rows = async (sql: string, args: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, args)).rows
  return {
    now: () => Date.now(),
    sequencesForStage: async (buyer, stage) =>
      (await rows('select id, mode, ai_config from sequences where buyer_id=$1 and enabled=true and trigger_stage_id=$2 order by id', [buyer, stage])) as SiteLeadSequence[],
    leadCreatedAt: async (lead, buyer) => {
      const r = await rows("select created_at from leads where id=$1 and assigned_to=$2 and platform='site'", [lead, buyer])
      return r[0] ? new Date(r[0].created_at as string).toISOString() : null
    },
    hasEnrollment: async (seq, lead) => (await rows('select 1 from sequence_enrollments where sequence_id=$1 and lead_id=$2', [seq, lead])).length > 0,
    firstStepDelayHours: async seq => Number((await rows('select delay_hours from sequence_steps where sequence_id=$1 order by step_order limit 1', [seq]))[0]?.delay_hours ?? 0),
    aiDue: (seq, now) => {
      const c = validateAIConfig(seq.ai_config)
      return nextSendAt(new Date(now + c.initial_delay_minutes * 60_000), c)
    },
    blockReason: async (buyer, lead, seq, since) => ((await rows('select ai_sequence_block($1,$2,$3,$4) r', [buyer, lead, seq, since]))[0].r as string | null) ?? null,
    enroll: async (buyer, seq, lead, due) => {
      try { await rows('select enroll_sequence($1,$2,$3,$4)', [buyer, seq, lead, due]); return { duplicate: false } }
      catch (e) { if ((e as { code?: string }).code === '23505') return { duplicate: true }; throw e }
    },
  }
}

async function setup() {
  // Fixture compartilhada: migrations reais 004–073 em PGlite + compradores/funis sintéticos.
  const { db, q } = await fixture()
  await db.exec(readFileSync('supabase/migrations/081_site_lead_intake.sql', 'utf8'))
  // Sequência tradicional "Primeiro Contato" (1 etapa, imediata) com gatilho no estágio de destino.
  const SEQ = uuid(61)
  await q(`insert into templates(id,buyer_id,is_system) values($1,$2,false)`, [uuid(71), BUYER])
  await q(`insert into sequences(id,buyer_id,name,enabled,mode,trigger_stage_id) values($1,$2,'Primeiro Contato',true,'legacy',$3)`, [SEQ, BUYER, STAGE])
  await q(`insert into sequence_steps(sequence_id,step_order,delay_hours,template_id,step_type) values($1,0,0,$2,'send_template')`, [SEQ, uuid(71)])
  const ports = pgPorts(db)
  const sender: string[] = [] // remetente simulado: registra o disparo, nunca envia
  const stats = { hookCalls: 0, summaries: [] as Array<{ enrolled: number; blocked: Array<{ reason: string }>; failed: number }> }
  const rpc: IntakeDb['rpc'] = async (fn, a) => {
    try {
      const r = await db.query<{ r: unknown }>('select site_lead_intake($1,$2,$3,$4,$5,$6,$7::jsonb,$8) r',
        [a.p_buyer, a.p_pipeline, a.p_stage, a.p_name, a.p_phone, a.p_form, JSON.stringify(a.p_raw), a.p_idem])
      assert.equal(fn, 'site_lead_intake')
      return { data: r.rows[0].r, error: null }
    } catch (e) { return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code } } }
  }
  /** Mesmo encadeamento da rota; `before` permite criar a condição de trava logo após o lead nascer. */
  const run = (request: Request, opts: { before?: (c: SiteLeadCreated) => Promise<void>; ports?: SiteLeadSequencePorts; timeoutMs?: number } = {}) =>
    handleSiteLeadIntake(request, { rpc }, ENV, {
      afterCreateTimeoutMs: opts.timeoutMs,
      afterCreate: async created => {
        stats.hookCalls++
        if (opts.before) await opts.before(created)
        stats.summaries.push(await enrollSiteLeadAndDispatch(created, opts.ports ?? ports, id => { sender.push(id) }))
      },
    })
  const enrollments = (lead?: string) => q('select * from sequence_enrollments where ($1::uuid is null or lead_id=$1) order by enrolled_at', [lead ?? null])
  return { db, q, run, ports, sender, stats, enrollments, SEQ }
}

test('lead CRIADO pelo formulário é inscrito na sequência do estágio e o disparo inicial é pedido uma vez', async () => {
  const { db, run, sender, enrollments, SEQ } = await setup()
  try {
    const before = Date.now()
    const res = await run(req(1))
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; lead_id: string; deduped: boolean }
    assert.deepEqual([body.ok, body.deduped], [true, false])
    const e = await enrollments(body.lead_id)
    assert.equal(e.length, 1)
    assert.equal(e[0].sequence_id, SEQ); assert.equal(e[0].buyer_id, BUYER)
    assert.equal(e[0].status, 'active'); assert.equal(e[0].mode, 'legacy'); assert.equal(e[0].current_step, 0)
    assert.ok(new Date(e[0].next_run_at).getTime() <= Date.now() + 1000, 'delay 0h = vence já')
    assert.ok(new Date(e[0].next_run_at).getTime() >= before - 1000)
    assert.deepEqual(sender, [body.lead_id])
  } finally { await db.close() }
})

test('dedupe (idem e telefone/30d) NÃO inscreve de novo nem dispara: 1 inscrição só', async () => {
  const { db, run, sender, enrollments, stats } = await setup()
  try {
    const a = await (await run(req(1))).json() as { lead_id: string }
    assert.equal(stats.hookCalls, 1)
    const sameIdem = await (await run(req(1, { whatsapp: '+15559999999' }))).json() as { lead_id: string; deduped: boolean }
    const samePhone = await (await run(req(1, { idem: 'novo' }))).json() as { lead_id: string; deduped: boolean }
    assert.deepEqual([sameIdem.lead_id, sameIdem.deduped], [a.lead_id, true])
    assert.deepEqual([samePhone.lead_id, samePhone.deduped], [a.lead_id, true])
    assert.equal(stats.hookCalls, 1, 'gancho só roda com created=true')
    assert.equal((await enrollments()).length, 1)
    assert.equal(sender.length, 1)
  } finally { await db.close() }
})

test('idempotente: repetir a inscrição não cria segunda nem reativa inscrição já parada/concluída', async () => {
  const { db, q, run, ports, enrollments, SEQ } = await setup()
  try {
    const { lead_id } = await (await run(req(1))).json() as { lead_id: string }
    const ctx = { leadId: lead_id, buyerId: BUYER, stageId: STAGE }
    const again = await enrollSiteLeadInStageSequences(ctx, ports)
    assert.deepEqual([again.enrolled, again.already, again.failed], [0, 1, 0])
    // inscrição já concluída/parada: continua como está (nada de reativar)
    await q(`update sequence_enrollments set status='completed', completed_at=now(), current_step=1 where lead_id=$1`, [lead_id])
    const third = await enrollSiteLeadInStageSequences(ctx, ports)
    assert.equal(third.enrolled, 0)
    const e = await enrollments(lead_id)
    assert.equal(e.length, 1)
    assert.deepEqual([e[0].status, e[0].current_step, e[0].sequence_id], ['completed', 1, SEQ])
    // corrida: a RPC devolve duplicata (23505) → conta como já inscrito, sem erro
    const raced = { ...ports, hasEnrollment: async () => false }
    await q('delete from sequence_enrollments')
    await ports.enroll(BUYER, SEQ, lead_id, new Date().toISOString())
    const r = await enrollSiteLeadInStageSequences(ctx, raced)
    assert.deepEqual([r.enrolled, r.already, r.failed], [0, 1, 0])
    assert.equal((await enrollments(lead_id)).length, 1)
  } finally { await db.close() }
})

test('falha na inscrição (banco, RPC, leitura, timeout) NUNCA derruba a criação do lead: 200 + lead + cartão', async () => {
  const log = console.error; console.error = () => {}
  try {
    const cases: Array<[string, (p: SiteLeadSequencePorts) => SiteLeadSequencePorts, number | undefined]> = [
      ['leitura das sequências', p => ({ ...p, sequencesForStage: async () => { throw new Error('boom') } }), undefined],
      ['RPC enroll', p => ({ ...p, enroll: async () => { throw new Error('boom') } }), undefined],
      ['gancho trava (timeout)', p => ({ ...p, sequencesForStage: () => new Promise(() => {}) }), 50],
    ]
    for (const [name, wrap, timeoutMs] of cases) {
      const { db, q, run, ports, sender, enrollments } = await setup()
      try {
        const res = await run(req(1), { ports: wrap(ports), timeoutMs })
        assert.equal(res.status, 200, name)
        const body = await res.json() as { ok: boolean; lead_id: string }
        assert.equal(body.ok, true, name)
        assert.equal((await q('select count(*)::int n from leads where id=$1', [body.lead_id]))[0].n, 1, name)
        assert.equal((await q('select count(*)::int n from pipeline_leads where lead_id=$1 and stage_id=$2', [body.lead_id, STAGE]))[0].n, 1, name)
        assert.equal((await enrollments()).length, 0, name)
        assert.equal(sender.length, 0, name)
      } finally { await db.close() }
    }
    // gancho que lança de forma síncrona
    const { db } = await setup()
    try {
      const res = await handleSiteLeadIntake(req(2), { rpc: async (fn, a) => ({ data: (await db.query<{ r: unknown }>('select site_lead_intake($1,$2,$3,$4,$5,$6,$7::jsonb,$8) r', [a.p_buyer, a.p_pipeline, a.p_stage, a.p_name, a.p_phone, a.p_form, JSON.stringify(a.p_raw), a.p_idem])).rows[0].r, error: fn ? null : null }) }, ENV, { afterCreate: () => { throw new Error('sync') } })
      assert.equal(res.status, 200)
    } finally { await db.close() }
  } finally { console.error = log }
})

test('uma sequência com defeito não impede as outras: falha contada, a boa é inscrita', async () => {
  const { db, q, run, ports, enrollments } = await setup()
  try {
    const BAD = uuid(62)
    await q(`insert into sequences(id,buyer_id,name,enabled,mode,ai_config,trigger_stage_id) values($1,$2,'IA quebrada',true,'ai_until_reply','{"goal":"nope"}',$3)`, [BAD, BUYER, STAGE])
    const { lead_id } = await (await run(req(1), { ports })).json() as { lead_id: string }
    const e = await enrollments(lead_id)
    assert.deepEqual(e.map(x => x.sequence_id), [uuid(61)])
  } finally { await db.close() }
})

test('só sequências do comprador, habilitadas e com gatilho NESTE estágio', async () => {
  const { db, q, run, enrollments } = await setup()
  try {
    await q(`insert into pipeline_stages(id,pipeline_id,name,position) values($1,$2,'Outro',5)`, [OTHER_STAGE, PIPE])
    await q(`insert into sequences(id,buyer_id,name,enabled,mode,trigger_stage_id) values($1,$2,'desligada',false,'legacy',$3)`, [uuid(63), BUYER, STAGE])
    await q(`insert into sequences(id,buyer_id,name,enabled,mode,trigger_stage_id) values($1,$2,'outro estágio',true,'legacy',$3)`, [uuid(64), BUYER, OTHER_STAGE])
    await q(`insert into sequences(id,buyer_id,name,enabled,mode,trigger_stage_id) values($1,$2,'sem gatilho',true,'legacy',NULL)`, [uuid(65), BUYER])
    await q(`insert into sequences(id,buyer_id,name,enabled,mode,trigger_stage_id) values($1,$2,'de outro comprador',true,'legacy',$3)`, [uuid(66), uuid(2), uuid(32)])
    const { lead_id } = await (await run(req(1))).json() as { lead_id: string }
    assert.deepEqual((await enrollments(lead_id)).map(x => x.sequence_id), [uuid(61)])
  } finally { await db.close() }
})

test('travas do banco valem: descadastro, supressão, "já escreveu", comprador inativo, arquivado, fechado → nada é inscrito', async () => {
  const blockers: Array<[string, string, (q: (s: string, a?: unknown[]) => Promise<any[]>, c: SiteLeadCreated) => Promise<void>]> = [ // eslint-disable-line @typescript-eslint/no-explicit-any
    ['descadastro (sms_opted_out)', 'optout', (q, c) => q('update leads set sms_opted_out=true where id=$1', [c.leadId]).then(() => {})],
    ['supressão persistente', 'manual', (q, c) => q(`insert into ai_sequence_suppressions(buyer_id,lead_id,reason) values($1,$2,'manual')`, [c.buyerId, c.leadId]).then(() => {})],
    ['supressão de descadastro', 'optout', (q, c) => q(`insert into ai_sequence_suppressions(buyer_id,lead_id,reason) values($1,$2,'optout')`, [c.buyerId, c.leadId]).then(() => {})],
    ['já escreveu (WhatsApp recebido)', 'replied', (q, c) => q(`insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,sent_at) values($1,$2,'in','15550001001','x','oi',now())`, [c.buyerId, c.leadId]).then(() => {})],
    ['já escreveu (SMS recebido)', 'replied', (q, c) => q(`insert into sms_messages(lead_id,direction,body,created_at) values($1,'in','oi',now())`, [c.leadId]).then(() => {})],
    ['comprador inativo', 'buyer_inactive', (q, c) => q('update buyers set is_active=false where id=$1', [c.buyerId]).then(() => {})],
    ['lead arquivado', 'archived', (q, c) => q('update leads set archived=true where id=$1', [c.leadId]).then(() => {})],
    ['contrato fechado', 'sold', (q, c) => q('update leads set contract_closed=true where id=$1', [c.leadId]).then(() => {})],
  ]
  for (const [name, reason, apply] of blockers) {
    const { db, q, run, sender, enrollments, stats } = await setup()
    try {
      const res = await run(req(1), { before: c => apply(q, c) })
      assert.equal(res.status, 200, name)
      assert.deepEqual(stats.summaries.map(x => [x.enrolled, x.failed, x.blocked.map(b => b.reason)]), [[0, 0, [reason]]], `${name}: bloqueado pelo motivo certo`)
      assert.equal((await enrollments()).length, 0, `${name}: não deve inscrever`)
      assert.equal(sender.length, 0, `${name}: não deve disparar`)
      assert.equal((await q("select count(*)::int n from leads where platform='site'"))[0].n, 1, `${name}: lead continua criado`)
    } finally { await db.close() }
  }
})

test('mensagem recebida ANTES do lead existir (outro contato) não bloqueia; só vale desde a criação', async () => {
  const { db, q, run, enrollments } = await setup()
  try {
    // Mensagem antiga sem lead_id não pertence a este lead novo.
    await q(`insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,sent_at) values($1,NULL,'in','15550001001','x','oi',now() - interval '2 days')`, [BUYER])
    const { lead_id } = await (await run(req(1))).json() as { lead_id: string }
    assert.equal((await enrollments(lead_id)).length, 1)
  } finally { await db.close() }
})

test('resposta DEPOIS da inscrição pára a sequência (regra de pausa existente) — sem reativar', async () => {
  const { db, q, run, ports, enrollments } = await setup()
  try {
    const { lead_id } = await (await run(req(1))).json() as { lead_id: string }
    assert.equal((await enrollments(lead_id))[0].status, 'active')
    // O claim do banco (claim_legacy_sequence) aplica ai_sequence_block com enrolled_at: resposta posterior → stopped.
    await q(`insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,sent_at) values($1,$2,'in','15550001001','x','oi',clock_timestamp())`, [BUYER, lead_id])
    await q(`update sequence_enrollments set next_run_at=now() - interval '1 minute' where lead_id=$1`, [lead_id])
    const claimed = await q('select * from claim_legacy_sequence((select id from sequence_enrollments where lead_id=$1))', [lead_id])
    assert.equal(claimed.length, 0)
    const e = (await enrollments(lead_id))[0]
    assert.deepEqual([e.status, e.stop_reason], ['stopped', 'replied'])
    // reinscrever não reativa
    const again = await enrollSiteLeadInStageSequences({ leadId: lead_id, buyerId: BUYER, stageId: STAGE }, ports)
    assert.equal(again.enrolled, 0)
    assert.equal((await enrollments(lead_id))[0].status, 'stopped')
  } finally { await db.close() }
})

test('sequência ai_until_reply: respeita o atraso inicial/janela da config e é inscrita pela RPC real', async () => {
  const { db, q, run, enrollments } = await setup()
  try {
    await q('update sequences set enabled=false where id=$1', [uuid(61)])
    await q(`insert into sequences(id,buyer_id,name,enabled,mode,ai_config,trigger_stage_id) values($1,$2,'IA',true,'ai_until_reply',$3::jsonb,$4)`, [uuid(67), BUYER, JSON.stringify(AI_CONFIG), STAGE])
    const before = Date.now()
    const { lead_id } = await (await run(req(1))).json() as { lead_id: string }
    const e = await enrollments(lead_id)
    assert.equal(e.length, 1)
    assert.deepEqual([e[0].sequence_id, e[0].mode, e[0].status], [uuid(67), 'ai_until_reply', 'active'])
    const due = new Date(e[0].next_run_at).getTime()
    assert.ok(due >= before + 30 * 60_000 - 1000, 'respeita initial_delay_minutes=30')
    assert.ok(due <= before + 31 * 60_000 + 5000)
  } finally { await db.close() }
})

test('sequência ai_until_reply: lead que já escreveu NÃO é inscrito (ai_sequence_block)', async () => {
  const { db, q, run, enrollments, stats } = await setup()
  try {
    await q('update sequences set enabled=false where id=$1', [uuid(61)])
    await q(`insert into sequences(id,buyer_id,name,enabled,mode,ai_config,trigger_stage_id) values($1,$2,'IA',true,'ai_until_reply',$3::jsonb,$4)`, [uuid(67), BUYER, JSON.stringify(AI_CONFIG), STAGE])
    await run(req(1), { before: c => q(`insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,sent_at) values($1,$2,'in','15550001001','x','oi',now())`, [c.buyerId, c.leadId]).then(() => {}) })
    assert.deepEqual(stats.summaries.map(x => [x.enrolled, x.failed, x.blocked.map(b => b.reason)]), [[0, 0, ['replied']]])
    assert.equal((await enrollments()).length, 0)
  } finally { await db.close() }
})

test('unidade (portas simuladas): sem created_at não inscreve; sem sequências não consulta nada; delay da 1ª etapa é respeitado', async () => {
  const calls: string[] = []
  const NOW = Date.parse('2026-12-08T15:00:00Z')
  const mk = (over: Partial<SiteLeadSequencePorts> = {}): SiteLeadSequencePorts => ({
    now: () => NOW,
    sequencesForStage: async () => [{ id: 's1', mode: 'legacy', ai_config: null }],
    leadCreatedAt: async () => '2026-12-08T14:59:59.000Z',
    hasEnrollment: async () => false,
    firstStepDelayHours: async () => 2,
    aiDue: () => { throw new Error('não deve chamar') },
    blockReason: async () => null,
    enroll: async (_b, s, _l, due) => { calls.push(`${s}@${due}`); return { duplicate: false } },
    ...over,
  })
  const ctx = { leadId: 'l', buyerId: 'b', stageId: 'g' }
  const ok = await enrollSiteLeadInStageSequences(ctx, mk())
  assert.deepEqual(calls, ['s1@2026-12-08T17:00:00.000Z'])
  assert.deepEqual([ok.total, ok.enrolled], [1, 1])

  calls.length = 0
  const noCreated = await enrollSiteLeadInStageSequences(ctx, mk({ leadCreatedAt: async () => null }))
  assert.deepEqual([noCreated.enrolled, noCreated.failed, calls.length], [0, 1, 0])

  const none = await enrollSiteLeadInStageSequences(ctx, mk({ sequencesForStage: async () => [], leadCreatedAt: async () => { throw new Error('não deve chamar') } }))
  assert.equal(none.total, 0)

  const blocked = await enrollSiteLeadInStageSequences(ctx, mk({ blockReason: async () => 'optout' }))
  assert.deepEqual([blocked.enrolled, blocked.blocked], [0, [{ sequenceId: 's1', reason: 'optout' }]])
  assert.equal(calls.length, 0)

  // dispatch só quando nasceu inscrição; erro no dispatch não vaza
  const fired: string[] = []
  await enrollSiteLeadAndDispatch(ctx, mk({ blockReason: async () => 'replied' }), id => fired.push(id))
  assert.equal(fired.length, 0)
  await enrollSiteLeadAndDispatch(ctx, mk(), () => { throw new Error('x') })
})
