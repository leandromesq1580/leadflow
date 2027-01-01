import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fixture } from './admin-new-lead-assignment-fixture'
import { authorizedVoice, isCallNow, WDT, SALES } from '../src/lib/wdt-voice'
import { supabaseJarvisStore } from '../src/lib/jarvis-call'

const phone = '+' + '1202' + '5550123'
const consent = (at: string, action: string) => ({ version: 'wdt-voice-v1', scope: 'vendedor_initial_and_followup', at, phone, text: 'literal', granted: true, action })

test('botão único "Entrar em contato" vale como pedido de ligação agora; outros rótulos não', () => {
  const at = new Date().toISOString()
  const ok = (a: string) => authorizedVoice(consent(at, a), phone, '/vendedor', at, Date.parse(at), 'literal')
  assert.equal(ok('Entrar em contato'), true)
  assert.equal(ok('Quero uma ligação agora'), true)
  for (const bad of ['entrar em contato', 'Entrar em contato ', 'Prefiro só WhatsApp', 'Contato', '']) assert.equal(ok(bad), false, bad)
  assert.equal(isCallNow('Entrar em contato'), true)
  assert.equal(isCallNow(undefined), false)
  assert.equal(authorizedVoice({ ...consent(at, 'Entrar em contato'), text: 'outro aviso' }, phone, '/vendedor', at, Date.parse(at), 'literal'), false)
})

test('Postgres: 091 aceita "Entrar em contato" e preserva as travas do 089', async () => {
  const { db, q } = await fixture()
  try {
    await db.exec('alter table leads add column if not exists platform text; create table if not exists appointments(lead_id uuid);')
    for (const file of ['013_followup_status', '081_site_lead_intake', '084_site_lead_sequence_enrollment', '085_jarvis_call_queue', '086_wdt_followup', '087_wdt_owner_directive', '089_wdt_call_now', '091_wdt_call_now_contact'])
      await db.exec(readFileSync(`supabase/migrations/${file}.sql`, 'utf8'))
    const stage = '8c96c75f-9a8c-4b13-b68b-2cb1afe67c17'
    await q(`insert into buyers(id,auth_user_id,name,email,is_admin) values($1,$2,'Teste','demo@example.invalid',true)`, [WDT, randomUUID()])
    await q(`insert into pipelines(id,buyer_id,name,is_default) values($1,$2,'Vendas',true)`, [SALES, WDT])
    await q(`insert into pipeline_stages(id,pipeline_id,name,position) values($1,$2,'Novo',0)`, [stage, SALES])
    const at = new Date().toISOString()
    const make = async (action: string) => {
      const proof = consent(at, action)
      const r = (await q(`select wdt_site_intake(p_authorized=>true,p_buyer=>$1,p_pipeline=>$2,p_stage=>$3,p_name=>'Teste',p_phone=>$4,p_form=>'wdtagencia.digital/vendedor',p_idem=>$5,p_raw=>$6::jsonb) as r`,
        [WDT, SALES, stage, phone, 'idem-' + randomUUID().slice(0, 8), JSON.stringify({ source: 'site_intake', empresa: 'Limpeza', pagina: '/vendedor', recebido: at, voice_consent: proof })]))[0].r
      return { lead: r.lead_id as string, proof }
    }
    const allowed = async (lead: string, proof: object) => (await q(`select wdt_call_now_allowed($1,$2,$3::jsonb) as ok`, [lead, phone, JSON.stringify(proof)]))[0].ok
    const { lead, proof } = await make('Entrar em contato')
    assert.equal(await allowed(lead, proof), true)
    const rpc = async (fn: string, args: Record<string, unknown>) => ({ data: fn === 'wdt_extra_consents' ? [] : (await q(`select ${fn}(${Object.keys(args).map((k, i) => k + '=> $' + (i + 1)).join(',')}) as r`, Object.values(args)))[0].r, error: null })
    const row = async () => (await q('select * from leads where id=$1', [lead]))[0]
    const query = { select: () => query, eq: () => query, in: () => query, lt: () => query, limit: async () => ({ data: [] }), gte: async () => ({ data: [await row()] }), maybeSingle: async () => ({ data: await row() }) }
    const env = { VERCEL_ENV: 'production', WDT_CONSENT_FROM: '2025-01-01T00:00:00.000Z', WDT_BRIDGE_KEY: 'a'.repeat(64), JARVIS_CALL_ENABLED: '1', JARVIS_TOKEN: 'fixture', WDT_VOICE_V1_TEXT: 'literal', WDT_FOLLOWUP_ENABLED: '1', WDT_FOLLOWUP_PHONES: '+14075550101', JARVIS_CALL_ALLOWED_PHONES: '+14075550101' }
    const store = supabaseJarvisStore({ rpc, from: () => query } as unknown as Parameters<typeof supabaseJarvisStore>[0], env)
    assert.equal((await store.getLead(lead))?.callNow, true)
    for (const deny of ['update leads set sms_opted_out=true where id=$1', 'insert into appointments(lead_id) values($1)', 'update leads set archived=true where id=$1']) {
      await db.exec('begin'); await q(deny, [lead]); assert.equal(await allowed(lead, proof), false, deny); await db.exec('rollback')
    }
    assert.equal(await allowed(lead, { ...proof, action: 'Prefiro só WhatsApp' }), false)
    assert.equal((await q(`select has_function_privilege('authenticated','wdt_call_now_allowed(uuid,text,jsonb)','EXECUTE') as ok`))[0].ok, false)
  } finally { await db.close() }
})
