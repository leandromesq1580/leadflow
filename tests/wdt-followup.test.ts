import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleSiteLeadIntake, SITE_LEAD_DEFAULTS } from '../src/lib/site-lead-intake'

const phone = '+' + '12025550123'
const env = { SITE_LEAD_INTAKE_SECRET: 'x'.repeat(40), WDT_VOICE_V1_TEXT: 'Autorizo voz IA inicial e retorno.' }
const proof = { version: 'wdt-voice-v1', scope: 'vendedor_initial_and_followup', phone, granted: true, text: env.WDT_VOICE_V1_TEXT, at: new Date().toISOString() }
async function intake(voice: unknown, extra = {}) {
  let args: Record<string, unknown> = {}
  const res = await handleSiteLeadIntake(new Request('https://example.invalid', { method: 'POST', headers: { 'x-intake-secret': env.SITE_LEAD_INTAKE_SECRET },
    body: JSON.stringify({ nome: 'Teste', whatsapp: phone, pagina: 'https://wdtagencia.digital/vendedor/?utm_source=test', recebido: proof.at, idem: 'a1', voice_consent: voice, ...extra }) }), {
    async rpc(_, a) { args = a; return { data: { created: true, lead_id: SITE_LEAD_DEFAULTS.stageId }, error: null } },
  }, env)
  assert.equal(res.status, 200)
  return args
}

test('intake autenticado preserva o literal e vincula a prova a origem, número e relógios', async () => {
  const ok = await intake(proof)
  assert.deepEqual((ok.p_raw as Record<string, unknown>).voice_consent, proof)
  assert.equal(ok.p_authorized, true)
  for (const value of [null, false, ...[{ granted: false }, { granted: 'true' }, { text: 'sim' }, { phone: phone.slice(1) },
    { scope: 'other' }, { version: 'v2' }, { at: '2000-01-01T00:00:00Z' }, { at: 'wrong' }].map(x => ({ ...proof, ...x }))]) {
    assert.equal((await intake(value)).p_authorized, false)
  }
  for (const extra of [{ recebido: '' }, { idem: '' }, { pagina: 'https://wdtagencia.digital.invalid/vendedor' }]) {
    assert.equal((await intake(proof, extra)).p_authorized, false)
  }
})
