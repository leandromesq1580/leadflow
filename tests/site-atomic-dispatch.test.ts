import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { PGlite } from '@electric-sql/pglite'
import { handleSiteLeadIntake } from '../src/lib/site-lead-intake'
import { enrollSiteLeadAndDispatch } from '../src/lib/site-lead-sequences'
const { fixtureSql, buyer, pipe, stage } = createRequire(import.meta.url)('./site-sequence-fixture.cjs')

test('actual site route schedules committed enrollment once, never re-enrolls or dispatches dedupe', async () => {
 const db = new PGlite()
 try {
  await db.exec(fixtureSql())
  await db.exec(`insert into sequences(id,buyer_id,name,enabled,trigger_stage_id) values('00000000-0000-4000-8000-000000000010','${buyer}','Immediate',true,'${stage}');
   insert into sequence_steps(sequence_id,step_order,delay_hours,step_type,custom_body) values('00000000-0000-4000-8000-000000000010',0,0,'send_template','Hi');`)
  const scheduled: Array<() => Promise<void>> = [], processed: string[] = []
  let applicationEnrolls = 0
  const enqueued: string[] = [], attempted: string[] = [], order: string[] = []
  const env = { SITE_LEAD_INTAKE_SECRET:'x'.repeat(40), SITE_LEAD_INTAKE_BUYER_ID:buyer, SITE_LEAD_INTAKE_PIPELINE_ID:pipe, SITE_LEAD_INTAKE_STAGE_ID:stage }
  const rpc = async (_fn: string, a: Record<string, unknown>) => ({data:(await db.query('select site_lead_intake($1,$2,$3,$4,$5,$6,$7,$8) r',[a.p_buyer,a.p_pipeline,a.p_stage,a.p_name,a.p_phone,a.p_form,a.p_raw,a.p_idem])).rows[0].r,error:null})
  const deps: Record<string, unknown> = {
   'next/server': { after:(fn: () => Promise<void>) => scheduled.push(fn) },
   '@/lib/supabase/admin': { createAdminClient:() => ({rpc}) },
   '@/lib/site-lead-intake': { handleSiteLeadIntake:(request: Request, client: Parameters<typeof handleSiteLeadIntake>[1], _env: unknown, hooks: Parameters<typeof handleSiteLeadIntake>[3]) => handleSiteLeadIntake(request,client,env,hooks) },
   '@/lib/site-lead-sequences': { enrollSiteLeadAndDispatch },
   '@/lib/site-lead-sequences-runtime': { siteLeadSequencePorts:() => ({
    sequencesForStage:async () => (await db.query('select id,mode,ai_config from sequences')).rows,
    leadCreatedAt:async () => new Date().toISOString(), hasEnrollment:async () => true,
    enroll:async () => { applicationEnrolls++; throw Error('must not enroll after commit') },
   }) },
   '@/lib/sequence-engine': { processSequencesForLead:async (id: string) => { processed.push(id); order.push('sequences') } },
   '@/lib/jarvis-call': {
    defaultJarvisDeps:() => ({}),
    enqueueJarvisCall:async (c: { leadId: string }) => { enqueued.push(c.leadId); order.push('enqueue'); return { enqueued: true } },
    attemptJarvisCall:async (id: string) => { attempted.push(id); order.push('attempt'); return 'called' },
   },
  }
  const output: { POST?: (r: Request) => Promise<Response> } = {}
  const js = ts.transpileModule(readFileSync('src/app/api/webhook/site-lead/route.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  new Function('require','exports',js)((name: string) => { assert.ok(name in deps,name); return deps[name] },output)
  const invoke = (idem: string) => output.POST!(new Request('http://fixture.invalid/api/webhook/site-lead',{method:'POST',headers:{'x-intake-secret':env.SITE_LEAD_INTAKE_SECRET},body:JSON.stringify({nome:'Synthetic',whatsapp:'+15555550101',idem})}))
  const first = await invoke('one'); assert.equal(first.status,200)
  const body = await first.json(); assert.equal(body.deduped,false)
  assert.equal((await db.query('select count(*)::int n from sequence_enrollments')).rows[0].n,1)
  assert.equal(scheduled.length,1,'committed enrollment needs immediate processing, not only cron')
  await scheduled[0]()
  assert.deepEqual(processed,[body.lead_id])
  // Criado: enfileira/segura o WhatsApp ANTES, liga DEPOIS do 200 e só então processa a sequência
  assert.deepEqual([enqueued,attempted,order],[[body.lead_id],[body.lead_id],['enqueue','attempt','sequences']])
  scheduled.length = 1
  for (const status of ['active','completed','stopped','paused']) {
   await db.query('update sequence_enrollments set status=$1,current_step=3',[status])
   for (const idem of ['one','phone-retry']) assert.equal((await (await invoke(idem)).json()).deduped,true)
   const e = (await db.query('select status,current_step from sequence_enrollments')).rows[0]
   assert.deepEqual(e,{status,current_step:3})
   assert.equal(scheduled.length,1)
  }
  assert.equal(applicationEnrolls,0)
  assert.deepEqual([enqueued.length,attempted.length],[1,1],'dedupe nunca enfileira nem liga')
 } finally { await db.close() }
})
