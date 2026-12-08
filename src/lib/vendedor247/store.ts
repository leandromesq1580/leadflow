/**
 * Armazém do agente: o núcleo é síncrono (getConv/saveConv/event), então cada execução
 * carrega as conversas que vai tocar para a memória e `flush()` grava tudo de volta.
 * Privacidade: só conversa ELEGÍVEL guarda texto; o que o filtro ignora vira evento SEM
 * conteúdo e com telefone mascarado (4 últimos dígitos).
 */
export type Conv = Record<string, any> & { phone: string }

export type StoreDb = { from: (table: string) => any; rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: any }> }

import { createHash } from 'node:crypto'

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')
export const last4 = (p: unknown) => digits(p).slice(-4)

export type OutboxEntry = { phone_last4: string | null; kind: 'lead' | 'aviso'; mode: 'test' | 'live'; sent: boolean; tipo?: string; chars?: number; text?: string }

export function createMemoryStore(initial: Conv[] = []) {
  const convs = new Map<string, Conv>(initial.map(c => [digits(c.phone), c]))
  const dirty = new Set<string>()
  const events: { phone_last4: string | null; type: string; data: Record<string, unknown> }[] = []
  const outbox: OutboxEntry[] = []
  return {
    getConv: (phone: string) => convs.get(digits(phone)) ?? null,
    saveConv(conv: Conv) { const p = digits(conv.phone); convs.set(p, conv); dirty.add(p) },
    listConvs: () => [...convs.values()],
    event(type: string, data: Record<string, any> = {}) {
      const { phone, ...rest } = data
      events.push({ phone_last4: phone ? last4(phone) : null, type, data: rest })
    },
    ignored(phone: string, reason: string, now: number) {
      events.push({ phone_last4: last4(phone), type: 'ignorado', data: { reason, at: new Date(now).toISOString() } })
    },
    outboxPush: (e: OutboxEntry) => { outbox.push(e) },
    // Para os testes e para o flush:
    _dirty: () => [...dirty].map(p => convs.get(p)!).filter(Boolean),
    _events: () => events,
    _outbox: () => outbox,
    _clear() { dirty.clear(); events.length = 0; outbox.length = 0 },
  }
}
export type MemoryStore = ReturnType<typeof createMemoryStore>

/** Lê do banco as conversas pedidas (ou todas as vivas, para o cron). */
export async function loadConvs(db: StoreDb, phones?: string[]): Promise<Conv[]> {
  let q = db.from('vendedor247_conversations').select('phone, data')
  q = phones ? q.in('phone', phones.map(digits)) : q.in('status', ['ativo', 'agendado'])
  const { data, error } = await q
  if (error) throw new Error('v247_load_failed:' + (error.message || error.code))
  return (data || []).map((r: any) => r.data).filter((d: any) => d && d.phone)
}

/** Grava conversas alteradas, eventos e saídas. Falha de gravação PROPAGA (não some em silêncio). */
export async function flush(db: StoreDb, store: MemoryStore): Promise<void> {
  const rows = store._dirty().map(c => ({
    phone: digits(c.phone),
    status: c.status || 'ativo',
    data: c,
    paused_until: c.paused_until ? new Date(c.paused_until).toISOString() : null,
    updated_at: new Date().toISOString(),
  }))
  if (rows.length) {
    const { error } = await db.from('vendedor247_conversations').upsert(rows, { onConflict: 'phone' })
    if (error) throw new Error('v247_save_failed:' + (error.message || error.code))
  }
  const ev = store._events()
  if (ev.length) await db.from('vendedor247_events').insert(ev)
  const ob = store._outbox()
  if (ob.length) await db.from('vendedor247_outbox').insert(ob)
  store._clear()
}

// ---------- histórico mínimo de números que NÃO são conversa do agente ----------
// Por que existe: "1ª mensagem" e "o Leandro já respondeu" precisam de memória sobre números desconhecidos
// (família, amigos), mas essa memória não pode guardar conteúdo. Cada número vira UMA linha com chave
// pseudonimizada (hash), sem texto e sem o telefone: só "quando apareceu pela 1ª vez" e "pausado até".
// Fica em vendedor247_conversations com status 'historico' (o cron só lê 'ativo'/'agendado', então nunca a vê).
export type History = { kind: 'historico'; first_seen_at: number; paused_until?: number | null }
export const historyKey = (phone: unknown) => 'hist:' + createHash('sha256').update('v247|' + digits(phone)).digest('hex').slice(0, 40)

export async function readHistory(db: StoreDb, phone: string): Promise<History | null> {
  const { data, error } = await db.from('vendedor247_conversations').select('data').eq('phone', historyKey(phone)).maybeSingle()
  if (error) throw new Error('v247_historico_leitura:' + (error.message || error.code))
  const d = data?.data
  return d && d.kind === 'historico' ? (d as History) : null
}

export async function writeHistory(db: StoreDb, phone: string, patch: { paused_until?: number | null }, now: number): Promise<void> {
  const cur = await readHistory(db, phone)
  const next: History = { kind: 'historico', first_seen_at: cur?.first_seen_at ?? now, paused_until: cur?.paused_until ?? null, ...patch }
  const { error } = await db.from('vendedor247_conversations').upsert([{
    phone: historyKey(phone), status: 'historico', data: next,
    paused_until: next.paused_until ? new Date(next.paused_until).toISOString() : null, updated_at: new Date(now).toISOString(),
  }], { onConflict: 'phone' })
  if (error) throw new Error('v247_historico_gravacao:' + (error.message || error.code))
}
