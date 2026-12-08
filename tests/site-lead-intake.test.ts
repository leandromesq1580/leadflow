import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { handleSiteLeadIntake, secretMatches, intakeTarget, SITE_LEAD_DEFAULTS, type IntakeDb } from '../src/lib/site-lead-intake'

const SECRET = 'x'.repeat(40)
const ENV = { SITE_LEAD_INTAKE_SECRET: SECRET }
const LEAD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const req = (body: unknown, headers: Record<string, string> = { 'x-intake-secret': SECRET }) =>
  new Request('http://x/api/webhook/site-lead', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
const ok = { nome: 'Fulano', whatsapp: '+5511999998888', empresa: 'ACME', pagina: '/vendedor', recebido: '2026-12-08T04:45:00Z', idem: 'abc-123' }
function fakeDb(result: { data?: unknown; error?: { message?: string; code?: string } | null } = { data: { lead_id: LEAD, created: true } }) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = []
  const db: IntakeDb = { rpc: async (fn, args) => { calls.push({ fn, args }); return { data: result.data ?? null, error: result.error ?? null } } }
  return { db, calls }
}

test('sem segredo, segredo errado ou rota sem segredo configurado: nada toca o banco', async () => {
  const { db, calls } = fakeDb()
  assert.equal((await handleSiteLeadIntake(req(ok, {}), db, ENV)).status, 401)
  assert.equal((await handleSiteLeadIntake(req(ok, { 'x-intake-secret': 'errado' }), db, ENV)).status, 401)
  assert.equal((await handleSiteLeadIntake(req(ok, { 'x-intake-secret': SECRET + 'x' }), db, ENV)).status, 401)
  assert.equal((await handleSiteLeadIntake(req(ok), db, {})).status, 503)
  assert.equal((await handleSiteLeadIntake(req(ok, {}), db, { SITE_LEAD_INTAKE_SECRET: '' })).status, 503)
  assert.equal((await handleSiteLeadIntake(req(ok, { 'x-intake-secret': '' }), db, { SITE_LEAD_INTAKE_SECRET: 'curto' })).status, 503)
  assert.equal(calls.length, 0)
  assert.equal(secretMatches(null, SECRET), false)
  assert.equal(secretMatches('', ''), false)
  assert.equal(secretMatches(SECRET, SECRET), true)
})

test('corpo válido chama a função com destino padrão e devolve {ok, lead_id}', async () => {
  const { db, calls } = fakeDb()
  const res = await handleSiteLeadIntake(req(ok), db, ENV)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, lead_id: LEAD, deduped: false })
  assert.equal(calls.length, 1)
  const a = calls[0].args
  assert.equal(calls[0].fn, 'site_lead_intake')
  assert.equal(a.p_buyer, SITE_LEAD_DEFAULTS.buyerId)
  assert.equal(a.p_pipeline, '495bab83-f0b9-4e68-a3ec-61e6bfdebf18')
  assert.equal(a.p_stage, '8c96c75f-9a8c-4b13-b68b-2cb1afe67c17')
  assert.equal(a.p_form, 'wdtagencia.digital/vendedor')
  assert.equal(a.p_idem, 'abc-123')
  assert.deepEqual(a.p_raw, { source: 'site_intake', empresa: 'ACME', pagina: '/vendedor', recebido: '2026-12-08T04:45:00Z' })
})

test('estágio configurável por variável de ambiente', async () => {
  const stage = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  assert.equal(intakeTarget({ SITE_LEAD_INTAKE_STAGE_ID: stage }).stageId, stage)
  const { db, calls } = fakeDb()
  await handleSiteLeadIntake(req(ok), db, { ...ENV, SITE_LEAD_INTAKE_STAGE_ID: stage })
  assert.equal(calls[0].args.p_stage, stage)
  // variável malformada nunca vira consulta
  const bad = fakeDb()
  assert.equal((await handleSiteLeadIntake(req(ok), bad.db, { ...ENV, SITE_LEAD_INTAKE_STAGE_ID: 'nao-uuid' })).status, 503)
  assert.equal(bad.calls.length, 0)
})

test('dedupe: função devolve lead existente → deduped:true com o mesmo lead_id', async () => {
  const { db } = fakeDb({ data: { lead_id: LEAD, created: false, reason: 'phone_30d' } })
  const body = await (await handleSiteLeadIntake(req(ok), db, ENV)).json()
  assert.deepEqual(body, { ok: true, lead_id: LEAD, deduped: true })
})

test('validação: entradas inválidas viram 400 sem tocar o banco', async () => {
  const { db, calls } = fakeDb()
  const bad: unknown[] = [
    'não é json', '[]', { ...ok, nome: '' }, { ...ok, nome: '   ' }, { ...ok, nome: 'x'.repeat(121) }, { ...ok, nome: 5 },
    { ...ok, whatsapp: '123' }, { ...ok, whatsapp: 'abc' }, { ...ok, whatsapp: '+0123456789' }, { ...ok, whatsapp: undefined },
    { ...ok, empresa: 'e'.repeat(201) }, { ...ok, pagina: {} }, { ...ok, idem: 'tem espaço' }, { ...ok, idem: 7 },
    JSON.stringify({ ...ok, empresa: 'z'.repeat(9000) }),
  ]
  for (const b of bad) assert.equal((await handleSiteLeadIntake(req(b as never), db, ENV)).status, 400, JSON.stringify(b).slice(0, 80))
  assert.equal(calls.length, 0)
  // idem e campos opcionais ausentes são aceitos
  const r = await handleSiteLeadIntake(req({ nome: 'A', whatsapp: '5511999998888' }), db, ENV)
  assert.equal(r.status, 200)
  assert.equal(calls[0].args.p_idem, null)
})

test('falha do banco vira 503 genérico, sem vazar mensagem nem dados', async () => {
  const log = console.error; console.error = () => {}
  try {
    const { db } = fakeDb({ error: { code: 'XX000', message: 'segredo interno do banco' } })
    const res = await handleSiteLeadIntake(req(ok), db, ENV)
    assert.equal(res.status, 503)
    const txt = await res.text()
    assert.ok(!txt.includes('segredo interno'))
    assert.equal((await handleSiteLeadIntake(req(ok), fakeDb({ data: { lead_id: 'lixo' } }).db, ENV)).status, 503)
    assert.equal((await handleSiteLeadIntake(req(ok), fakeDb({ data: null }).db, ENV)).status, 503)
  } finally { console.error = log }
})

// ── SQL real (PGlite): uma sessão só; prova a lógica, NÃO a disputa entre conexões.
type LeadRow = { phone: string; phone_digits: string; assigned_to: string; platform: string; form_name: string; status: string
  raw_data: { empresa: string; intake_idem: string }; meta_lead_id: string | null; assigned_at: string | null; notified_at: string | null; delivery_credit_id: string | null }
const buyer = '00000000-0000-0000-0000-000000000001'
const other = '00000000-0000-0000-0000-000000000002'
const pipe = '00000000-0000-0000-0000-0000000000a1'
const pipeOther = '00000000-0000-0000-0000-0000000000a2'
const stage = '00000000-0000-0000-0000-0000000000b1'
const stageOther = '00000000-0000-0000-0000-0000000000b2'
async function sqlSetup() {
  const db = new PGlite()
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), meta_lead_id text, name text NOT NULL, email text, phone text NOT NULL,
      city text, state text, interest text, campaign_name text, form_name text, platform text, raw_data jsonb, type text DEFAULT 'hot',
      status text DEFAULT 'new', product_type text DEFAULT 'lead', lead_language text DEFAULT 'pt', assigned_to uuid, assigned_at timestamptz,
      delivery_credit_id uuid, notified_at timestamptz, archived boolean NOT NULL DEFAULT false, created_at timestamptz DEFAULT now(),
      phone_digits text GENERATED ALWAYS AS (regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g')) STORED);
    CREATE TABLE pipelines (id uuid PRIMARY KEY, buyer_id uuid);
    CREATE TABLE pipeline_stages (id uuid PRIMARY KEY, pipeline_id uuid REFERENCES pipelines(id));
    CREATE TABLE pipeline_leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lead_id uuid NOT NULL REFERENCES leads(id), pipeline_id uuid NOT NULL,
      stage_id uuid NOT NULL REFERENCES pipeline_stages(id), position int DEFAULT 0, moved_at timestamptz DEFAULT now(), UNIQUE(lead_id, pipeline_id));
    CREATE TABLE lead_delivery_receipts (lead_id uuid); CREATE TABLE credits (id uuid, total_used int);
    CREATE FUNCTION trg_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.assigned_to IS NOT NULL AND NEW.assigned_at IS NOT NULL THEN INSERT INTO lead_delivery_receipts VALUES (NEW.id); END IF; RETURN NEW; END $$;
    CREATE TRIGGER t_receipt AFTER INSERT ON leads FOR EACH ROW EXECUTE FUNCTION trg_receipt();
    INSERT INTO pipelines VALUES ('${pipe}','${buyer}'), ('${pipeOther}','${other}');
    INSERT INTO pipeline_stages VALUES ('${stage}','${pipe}'), ('${stageOther}','${pipeOther}');
    INSERT INTO credits VALUES (gen_random_uuid(), 3);
  `)
  await db.exec(readFileSync(new URL('../supabase/migrations/081_site_lead_intake.sql', import.meta.url), 'utf8'))
  const call = async (phone: string, idem: string | null, name = 'Fulano', target: [string, string, string] = [buyer, pipe, stage]) =>
    (await db.query<{ r: { lead_id: string; created: boolean; reason: string } }>(
      'SELECT site_lead_intake($1,$2,$3,$4,$5,$6,$7::jsonb,$8) AS r',
      [...target, name, phone, 'wdtagencia.digital/vendedor', JSON.stringify({ source: 'site_intake', empresa: 'ACME' }), idem])).rows[0].r
  return { db, call }
}

test('SQL: cria lead + cartão no estágio, sem recibo, sem crédito, sem meta_lead_id, sem aviso', async () => {
  const { db, call } = await sqlSetup()
  try {
    const r = await call('+55 (11) 99999-8888', 'k1')
    assert.equal(r.created, true)
    const lead = (await db.query<LeadRow>('SELECT * FROM leads WHERE id=$1', [r.lead_id])).rows[0]
    assert.equal(lead.phone, '+5511999998888')
    assert.equal(lead.phone_digits, '5511999998888')
    assert.equal(lead.assigned_to, buyer)
    assert.equal(lead.platform, 'site')
    assert.equal(lead.form_name, 'wdtagencia.digital/vendedor')
    assert.equal(lead.status, 'assigned')
    assert.equal(lead.raw_data.empresa, 'ACME')
    assert.equal(lead.raw_data.intake_idem, 'k1')
    assert.equal(lead.meta_lead_id, null)
    assert.equal(lead.assigned_at, null)
    assert.equal(lead.notified_at, null)
    assert.equal(lead.delivery_credit_id, null)
    const pl = (await db.query<{ stage_id: string; pipeline_id: string }>('SELECT * FROM pipeline_leads WHERE lead_id=$1', [r.lead_id])).rows
    assert.equal(pl.length, 1)
    assert.equal(pl[0].stage_id, stage)
    assert.equal(pl[0].pipeline_id, pipe)
    assert.equal((await db.query<{ n: number }>('SELECT count(*)::int n FROM lead_delivery_receipts')).rows[0].n, 0)
    assert.equal((await db.query<{ total_used: number }>('SELECT total_used FROM credits')).rows[0].total_used, 3)
  } finally { await db.close() }
})

test('SQL: idempotência por idem e dedupe por telefone/30 dias', async () => {
  const { db, call } = await sqlSetup()
  try {
    const a = await call('+5511999998888', 'k1')
    const sameIdem = await call('+5521988887777', 'k1', 'Outro nome') // mesmo idem, telefone diferente
    assert.deepEqual([sameIdem.lead_id, sameIdem.created, sameIdem.reason], [a.lead_id, false, 'idem'])
    const samePhone = await call('55 11 99999 8888', 'k2') // mesmo telefone, formato diferente, idem novo
    assert.deepEqual([samePhone.lead_id, samePhone.created, samePhone.reason], [a.lead_id, false, 'phone_30d'])
    const noIdem = await call('+5511999998888', null)
    assert.equal(noIdem.lead_id, a.lead_id)
    const other2 = await call('+5521988887777', 'k3')
    assert.equal(other2.created, true)
    assert.notEqual(other2.lead_id, a.lead_id)
    assert.equal((await db.query<{ n: number }>('SELECT count(*)::int n FROM leads')).rows[0].n, 2)
    assert.equal((await db.query<{ n: number }>('SELECT count(*)::int n FROM pipeline_leads')).rows[0].n, 2)

    // fora da janela de 30 dias: novo cartão
    await db.query("UPDATE leads SET created_at = now() - interval '31 days' WHERE id=$1", [a.lead_id])
    const old = await call('+5511999998888', 'k4')
    assert.equal(old.created, true)
    assert.notEqual(old.lead_id, a.lead_id)
    // arquivado: não conta como duplicado
    await db.query('UPDATE leads SET archived = true WHERE id=$1', [old.lead_id])
    const afterArchive = await call('+5511999998888', 'k5')
    assert.equal(afterArchive.created, true)
  } finally { await db.close() }
})

test('SQL: lead de seguro do mesmo telefone não engole a entrada do site; destino de outro comprador é recusado', async () => {
  const { db, call } = await sqlSetup()
  try {
    await db.query("INSERT INTO leads (name, phone, platform, campaign_name, assigned_to) VALUES ('Seguro','+5511999998888','', 'Meta Lead Ads', $1)", [buyer])
    assert.equal((await call('+5511999998888', 'k1')).created, true)
    await assert.rejects(call('+5511111111111', 'k9', 'X', [buyer, pipeOther, stageOther]), /invalid_target/)
    await assert.rejects(call('+5511111111111', 'k9', 'X', [buyer, pipe, stageOther]), /invalid_target/)
    await assert.rejects(call('123', 'k9'), /invalid_phone/)
    await assert.rejects(call('+5511111111111', 'k9', '  '), /invalid_name/)
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int n FROM leads WHERE platform='site'")).rows[0].n, 1)
  } finally { await db.close() }
})

test('SQL: função só executa para service_role', async () => {
  const { db } = await sqlSetup()
  try {
    const q = async (role: string) => (await db.query<{ ok: boolean }>(
      `SELECT has_function_privilege('${role}', 'site_lead_intake(uuid,uuid,uuid,text,text,text,jsonb,text)', 'EXECUTE') AS ok`)).rows[0].ok
    assert.equal(await q('service_role'), true)
    assert.equal(await q('anon'), false)
    assert.equal(await q('authenticated'), false)
  } finally { await db.close() }
})
