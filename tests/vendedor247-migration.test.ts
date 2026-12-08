import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

// Migration 082 num Postgres de verdade (PGlite): cria só 3 tabelas + 2 funções e a fila é atômica.
async function fresh() {
  const db = new PGlite()
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE TABLE public.leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid());`)
  await db.exec(readFileSync('supabase/migrations/082_vendedor247_agent.sql', 'utf8'))
  return db
}

test('082 cria exatamente as tabelas do agente, com RLS ligada e sem policy', async () => {
  const db = await fresh()
  const t = await db.query<{ relname: string; relrowsecurity: boolean }>(
    `SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind='r' AND c.relname LIKE 'vendedor247_%' ORDER BY 1`)
  assert.deepEqual(t.rows.map(r => r.relname), ['vendedor247_conversations', 'vendedor247_events', 'vendedor247_outbox'])
  assert.ok(t.rows.every(r => r.relrowsecurity))
  const pol = await db.query(`SELECT 1 FROM pg_policies WHERE tablename LIKE 'vendedor247_%'`)
  assert.equal(pol.rows.length, 0)
})

test('082 não toca em dados existentes e é reaplicável', async () => {
  const db = await fresh()
  await db.exec(`INSERT INTO public.leads DEFAULT VALUES`)
  await db.exec(readFileSync('supabase/migrations/082_vendedor247_agent.sql', 'utf8'))
  assert.equal((await db.query<any>(`SELECT count(*)::int n FROM public.leads`)).rows[0]["n"], 1)
})

test('fila: duas mensagens simultâneas não se perdem; take zera e devolve tudo', async () => {
  const db = await fresh()
  await Promise.all([1, 2, 3].map(i => db.query(`SELECT public.v247_push_pending($1, NULL, $2::jsonb)`, ['15551230001', JSON.stringify({ text: 'm' + i })])))
  const row = await db.query<any>(`SELECT jsonb_array_length(pending) n, pending_since IS NOT NULL ps FROM vendedor247_conversations WHERE phone='15551230001'`)
  assert.equal(row.rows[0].n, 3); assert.equal(row.rows[0].ps, true)
  const taken = await db.query<any>(`SELECT public.v247_take_pending('15551230001') p`)
  assert.equal(taken.rows[0].p.length, 3)
  const after = await db.query<any>(`SELECT jsonb_array_length(pending) n, pending_since FROM vendedor247_conversations WHERE phone='15551230001'`)
  assert.equal(after.rows[0].n, 0); assert.equal(after.rows[0].pending_since, null)
  assert.deepEqual((await db.query<any>(`SELECT public.v247_take_pending('999') p`)).rows[0].p, [])
})
