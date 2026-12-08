// @ts-nocheck — banco falso em memória (só o que o agente usa); roda via tsx.
import test from 'node:test'
import assert from 'node:assert/strict'
import { vendedor247Hook } from '../src/lib/vendedor247/hook'
import { onInbound, onOwnerMessage, processPhone, runCron } from '../src/lib/vendedor247/runtime'
import { V247_OWNER_BUYER_ID } from '../src/lib/vendedor247/config'
import { SITE_LEAD_FORM } from '../src/lib/site-lead-intake'

// ---------- banco falso ----------
function splitTop(s: string) { const out: string[] = []; let d = 0, cur = ''; for (const ch of s) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && d === 0) { out.push(cur); cur = '' } else cur += ch } out.push(cur); return out }
function cond(row: any, c: string) {
  const m = c.match(/^([a-z_]+)\.(is|lt|in)\.(.*)$/)!; const [, col, op, val] = m
  if (op === 'is') return row[col] === null || row[col] === undefined
  if (op === 'lt') return row[col] !== null && row[col] !== undefined && row[col] < val
  if (op === 'in') return val.slice(1, -1).split(',').includes(String(row[col]))
  return false
}
function fakeDb(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = { settings: [], leads: [], buyers: [], whatsapp_messages: [], vendedor247_conversations: [], vendedor247_events: [], vendedor247_outbox: [], ...seed }
  let seq = 1
  const touched: string[] = []
  const from = (name: string) => {
    touched.push(name)
    const st: any = { f: [], op: 'select', payload: null, opts: {}, ord: null, lim: null, single: false, ret: false }
    const run = () => {
      const rows = tables[name]
      const match = (r: any) => st.f.every((fn: any) => fn(r))
      if (st.op === 'insert') { const arr = [].concat(st.payload); for (const r of arr) rows.push({ id: seq++, at: new Date().toISOString(), ...r }); return { data: null, error: null } }
      if (st.op === 'upsert') { for (const r of [].concat(st.payload)) { const i = rows.findIndex(x => x.phone === r.phone); if (i >= 0) rows[i] = { ...rows[i], ...r }; else rows.push({ pending: [], pending_since: null, locked_until: null, ...r }) } return { data: null, error: null } }
      if (st.op === 'update') { const hit = rows.filter(match); hit.forEach(r => Object.assign(r, st.payload)); return { data: st.ret ? hit.map(r => ({ ...r })) : null, error: null } }
      let out = rows.filter(match)
      if (st.ord) out = [...out].sort((a, b) => (a[st.ord.c] < b[st.ord.c] ? 1 : -1) * (st.ord.asc ? -1 : 1))
      if (st.lim) out = out.slice(0, st.lim)
      if (st.opts.head) return { data: null, count: out.length, error: null }
      return { data: st.single ? (out[0] ?? null) : out.map(r => ({ ...r })), count: out.length, error: null }
    }
    const q: any = {
      select(_c?: string, o: any = {}) { if (st.op === 'update') st.ret = true; st.opts = o; return q },
      insert(p: any) { st.op = 'insert'; st.payload = p; return q },
      update(p: any) { st.op = 'update'; st.payload = p; return q },
      upsert(p: any) { st.op = 'upsert'; st.payload = p; return q },
      eq(c: string, v: any) { st.f.push((r: any) => r[c] === v); return q },
      in(c: string, v: any[]) { st.f.push((r: any) => v.map(String).includes(String(r[c]))); return q },
      gte(c: string, v: any) { st.f.push((r: any) => r[c] >= v); return q },
      lt(c: string, v: any) { st.f.push((r: any) => r[c] !== null && r[c] !== undefined && r[c] < v); return q },
      not(c: string, _o: string, _v: any) { st.f.push((r: any) => r[c] !== null && r[c] !== undefined); return q },
      or(s: string) { const cs = splitTop(s); st.f.push((r: any) => cs.some(c => cond(r, c))); return q },
      order(c: string, o: any) { st.ord = { c, asc: o?.ascending !== false }; return q },
      limit(n: number) { st.lim = n; return q },
      maybeSingle() { st.single = true; return q },
      then(res: any, rej: any) { try { return Promise.resolve(run()).then(res, rej) } catch (e) { return Promise.reject(e).then(res, rej) } },
    }
    return q
  }
  const rpc = async (fn: string, a: any) => {
    const rows = tables.vendedor247_conversations
    if (fn === 'v247_push_pending') {
      let r = rows.find(x => x.phone === a.p_phone)
      if (!r) { r = { phone: a.p_phone, status: 'ativo', data: {}, pending: [], pending_since: null, locked_until: null }; rows.push(r) }
      r.pending = [...r.pending, a.p_msg]; r.pending_since = r.pending_since || new Date().toISOString()
      return { data: null, error: null }
    }
    if (fn === 'v247_take_pending') {
      const r = rows.find(x => x.phone === a.p_phone); const p = r ? r.pending : []
      if (r) { r.pending = []; r.pending_since = null }
      return { data: p, error: null }
    }
    return { data: null, error: { message: 'rpc?' } }
  }
  return { from, rpc, tables, touched }
}

const PH = '15551230001'
const setting = (value: any) => ({ key: 'vendedor247', value })
const formLead = (extra = {}) => ({ id: 'L1', form_name: SITE_LEAD_FORM, name: 'João', phone_digits: PH, created_at: new Date(Date.now() - 3600e3).toISOString(), ...extra })
const llmSays = (text: string) => ({ async complete() { return { content: text, toolCalls: [] } } })
const OK_TEXT = 'Olá João! Sou o assistente de IA do Leandro. Vi seu cadastro do Vendedor 24/7 e posso te mostrar a demonstração em 30 minutos. Você prefere de manhã ou à tarde?'
const spy = () => { const sent: any[] = []; return { sent, send: async (p: string, t: string) => { sent.push({ p, t }); return true } } }

// ---------- regressão: os outros 57 canais ----------
test('outros canais: o gancho retorna sem tocar em banco nem rede', async () => {
  const boom = new Proxy({}, { get() { throw new Error('tocou no banco') } })
  for (const owner of ['2b1971f5-cfa4-4256-bd9e-44c14cd61ffc', 'qualquer-outro', null, undefined]) {
    await vendedor247Hook(boom, { bridgeOwner: owner as any, isOut: false, contactPhone: PH, body: 'Vendedor 24/7' })
  }
})
test('gancho nunca lança, mesmo com banco quebrado no canal do dono', async () => {
  const boom = new Proxy({}, { get() { throw new Error('banco fora') } })
  await vendedor247Hook(boom, { bridgeOwner: V247_OWNER_BUYER_ID, isOut: false, contactPhone: PH, body: 'oi' })
})

// ---------- desligado por padrão ----------
test('sem linha em settings: desligado, nada gravado', async () => {
  const db = fakeDb({ leads: [formLead()] })
  assert.equal((await onInbound(db, { phone: PH, text: 'oi' })).action, 'desligado')
  assert.equal((await onOwnerMessage(db, { phone: PH, text: 'oi' })).action, 'desligado')
  assert.equal(db.tables.vendedor247_conversations.length + db.tables.vendedor247_events.length + db.tables.vendedor247_outbox.length, 0)
})
test('enabled:false explícito também desliga', async () => {
  const db = fakeDb({ settings: [setting({ enabled: false, mode: 'live' })] })
  assert.equal((await onInbound(db, { phone: PH, text: 'Vendedor 24/7' })).action, 'desligado')
})

// ---------- modo teste: nunca envia ----------
test('teste: lead do formulário (72h) entra, agente "responde" só no outbox, nada é enviado', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true })], leads: [formLead()] })
  const s = spy()
  const r = await onInbound(db, { phone: PH, text: 'Oi, acabei de preencher o formulário' })
  assert.equal(r.action, 'enfileirado'); assert.equal(r.eligible, 'formulario_72h')
  const p = await processPhone(db, PH, { llm: llmSays(OK_TEXT), send: s.send })
  assert.equal(p.action, 'processado')
  assert.equal(s.sent.length, 0, 'modo teste não envia')
  const ob = db.tables.vendedor247_outbox
  assert.ok(ob.length >= 1 && ob.every(o => o.sent === false && o.mode === 'test'))
  assert.ok(ob.some(o => o.kind === 'lead' && o.text === OK_TEXT))
  const conv = db.tables.vendedor247_conversations[0]
  assert.equal(conv.status, 'ativo'); assert.equal(conv.data.messages.filter((m: any) => m.role === 'lead').length, 1)
  assert.equal(conv.locked_until, null, 'trava liberada')
  assert.ok(db.tables.vendedor247_events.every(e => !JSON.stringify(e).includes(PH)), 'eventos só com 4 últimos dígitos')
})
test('formulário com mais de 72h não libera', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true })], leads: [formLead({ created_at: new Date(Date.now() - 80 * 3600e3).toISOString() })] })
  const r = await onInbound(db, { phone: PH, text: 'oi' })
  assert.equal(r.action, 'ignorado')
})

// ---------- filtro: quem NÃO pode ser atendido ----------
test('desconhecido sem palavra-chave: ignorado e NENHUM texto é guardado', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true })] })
  const r = await onInbound(db, { phone: '15559998888', text: 'segredo de familia 123' })
  assert.equal(r.action, 'ignorado'); assert.equal(r.reason, 'sem_criterio_de_entrada')
  assert.equal(db.tables.vendedor247_conversations.length, 0)
  assert.ok(!JSON.stringify(db.tables).includes('segredo'))
  assert.ok(!JSON.stringify(db.tables).includes('15559998888'))
  assert.ok(JSON.stringify(db.tables.vendedor247_events).includes('8888'))
})
test('palavra-chave na 1ª mensagem libera; se já havia conversa antes, não', async () => {
  const a = fakeDb({ settings: [setting({ enabled: true })] })
  const r1 = await onInbound(a, { phone: '15557001111', text: 'Olá! Quero o Vendedor 24/7' })
  assert.equal(r1.action, 'enfileirado'); assert.equal(r1.eligible, 'primeira_mensagem_vendedor247')
  const b = fakeDb({ settings: [setting({ enabled: true })], whatsapp_messages: [{ buyer_id: V247_OWNER_BUYER_ID, direction: 'in', from_phone: '15557001111', to_phone: '18632808023', body: 'oi', sent_at: new Date().toISOString() }] })
  assert.equal((await onInbound(b, { phone: '15557001111', text: 'Vendedor 24/7' })).action, 'ignorado')
})
test('lead/cliente de outro funil nunca, nem com palavra-chave; cliente cadastrado idem', async () => {
  const a = fakeDb({ settings: [setting({ enabled: true })], leads: [formLead({ form_name: 'seguro-de-vida' })] })
  const r = await onInbound(a, { phone: PH, text: 'Vendedor 24/7' })
  assert.equal(r.reason, 'outro_funil')
  const b = fakeDb({ settings: [setting({ enabled: true })], buyers: [{ id: 'b1', is_active: true, phone: '+1(555)700-2222', whatsapp: null }] })
  assert.equal((await onInbound(b, { phone: '15557002222', text: 'Vendedor 24/7' })).reason, 'outro_funil')
})
test('números da empresa (786 avisos e 863-280-8696 vendas) nunca', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true })] })
  for (const n of ['17867442126', '18632808696']) assert.equal((await onInbound(db, { phone: n, text: 'Vendedor 24/7' })).reason, 'numero_da_empresa')
})
test('Leandro respondeu nas últimas 24h (humano): agente não entra', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true })], leads: [formLead()], whatsapp_messages: [{ buyer_id: V247_OWNER_BUYER_ID, direction: 'out', to_phone: PH, body: 'Oi João, aqui é o Leandro', sent_at: new Date(Date.now() - 3600e3).toISOString() }] })
  assert.equal((await onInbound(db, { phone: PH, text: 'oi' })).reason, 'leandro_respondeu_ha_menos_de_24h')
})

// ---------- envio real: só live ou allowlist ----------
test('live: resposta e aviso saem de verdade e ficam registrados como enviados', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true, mode: 'live', notify_to: '15550001234' })], leads: [formLead()] })
  const s = spy()
  await onInbound(db, { phone: PH, text: 'oi' })
  await processPhone(db, PH, { llm: llmSays(OK_TEXT), send: s.send })
  assert.deepEqual(s.sent.map(x => x.p), [PH]); assert.equal(s.sent[0].t, OK_TEXT)
  assert.ok(db.tables.vendedor247_outbox.some(o => o.kind === 'lead' && o.sent === true && o.mode === 'live'))
})
test('teste + allowlist: só o número liberado recebe de verdade', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true, allowlist: ['15551230001'] })], leads: [formLead(), formLead({ id: 'L2', phone_digits: '15551230002' })] })
  const s = spy()
  for (const ph of [PH, '15551230002']) { await onInbound(db, { phone: ph, text: 'oi' }); await processPhone(db, ph, { llm: llmSays(OK_TEXT), send: s.send }) }
  assert.deepEqual(s.sent.map(x => x.p), [PH])
})
test('envio que falha: erro registrado e trava liberada (nada fica preso)', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true, mode: 'live' })], leads: [formLead()] })
  await onInbound(db, { phone: PH, text: 'oi' })
  const notes: any[] = []
  const r = await processPhone(db, PH, { llm: llmSays(OK_TEXT), send: async (p: string, t: string) => { notes.push(p); return p === PH ? false : true } })
  assert.equal(r.results[0].action, 'erro')
  assert.equal(db.tables.vendedor247_conversations[0].locked_until, null)
  assert.ok(db.tables.vendedor247_outbox.some(o => o.kind === 'lead' && o.sent === false))
  assert.ok(db.tables.vendedor247_outbox.some(o => o.kind === 'aviso' && o.sent === true && /não conseguiu responder/.test(o.text)), 'Leandro é avisado')
  assert.ok(db.tables.vendedor247_events.some(e => e.type === 'erro_processamento'))
})

// ---------- dono digitando / #agente ----------
test('dono: eco do próprio envio do agente é ignorado; digitação humana pausa; #agente marca', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true, mode: 'live' })], leads: [formLead()] })
  const s = spy()
  await onInbound(db, { phone: PH, text: 'oi' }); await processPhone(db, PH, { llm: llmSays(OK_TEXT), send: s.send })
  assert.equal((await onOwnerMessage(db, { phone: PH, text: OK_TEXT })).action, 'eco_do_agente')
  assert.equal(db.tables.vendedor247_conversations[0].data.paused_until, null)
  assert.equal((await onOwnerMessage(db, { phone: PH, text: 'Oi João, deixa que eu falo contigo' })).action, 'pausado_24h')
  assert.ok(db.tables.vendedor247_conversations[0].data.paused_until > Date.now())
  assert.equal((await onInbound(db, { phone: PH, text: 'ok' })).reason, 'pausado_leandro_digitou')
  // #agente em número desconhecido: passa a ser atendido
  const m = await onOwnerMessage(db, { phone: '15557003333', text: '#agente' })
  assert.equal(m.action, 'marcado')
  assert.equal((await onInbound(db, { phone: '15557003333', text: 'oi, pode me ajudar?' })).eligible ?? 'x', 'marcado_pelo_leandro')
})
test('Leandro digita em chat sem conversa do agente: nada é criado', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true })] })
  assert.equal((await onOwnerMessage(db, { phone: '15557004444', text: 'oi mãe' })).action, 'sem_conversa')
  assert.equal(db.tables.vendedor247_conversations.length, 0)
})

// ---------- trava de concorrência e cron ----------
test('duas execuções ao mesmo tempo: a segunda sai ("ocupado"), sem resposta dupla', async () => {
  const db = fakeDb({ settings: [setting({ enabled: true })], leads: [formLead()] })
  await onInbound(db, { phone: PH, text: 'oi' })
  db.tables.vendedor247_conversations[0].locked_until = new Date(Date.now() + 60e3).toISOString()
  assert.equal((await processPhone(db, PH, { llm: llmSays(OK_TEXT) })).action, 'ocupado')
  assert.equal(db.tables.vendedor247_conversations[0].pending.length, 1, 'fila preservada')
})
test('cron: processa fila esquecida e não faz nada se desligado', async () => {
  const off = fakeDb()
  assert.equal((await runCron(off)).action, 'desligado')
  const db = fakeDb({ settings: [setting({ enabled: true })], leads: [formLead()] })
  await onInbound(db, { phone: PH, text: 'oi' })
  db.tables.vendedor247_conversations[0].pending_since = new Date(Date.now() - 60e3).toISOString()
  const r = await runCron(db, { llm: llmSays(OK_TEXT) })
  assert.equal(r.fila, 1)
  assert.equal(db.tables.vendedor247_conversations[0].pending.length, 0)
})
