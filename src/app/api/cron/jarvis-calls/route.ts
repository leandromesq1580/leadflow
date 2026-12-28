import { NextRequest, NextResponse } from 'next/server'
import { defaultJarvisDeps, drainJarvisCalls } from '@/lib/jarvis-call'

import {pendingConsent} from '@/lib/wdt-rollout'
import { runFollowup } from '@/lib/wdt-followup'
import { createAdminClient } from '@/lib/supabase/admin'

export const maxDuration = 60

/**
 * Minuto a minuto: liga para o próximo lead da fila (jarvis_call_queue) que já venceu — leads que chegaram
 * fora da janela 9h–20h de Orlando ou enquanto outra ligação estava em curso. No máximo 1 ligação por execução.
 * Sem JARVIS_CALL_ENABLED=1 (ou sem JARVIS_TOKEN) não faz nada.
 */
export async function GET(request: NextRequest) {
  const secret = (process.env.CRON_SECRET || '').trim()
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    const { looked, results } = await drainJarvisCalls(defaultJarvisDeps())
    let followup = 'disabled'
    if (process.env.WDT_VOICE_V1_TEXT) {
      try {
        const db=createAdminClient()
        followup = await runFollowup({rpc:db.rpc.bind(db),pendingConsent:()=>pendingConsent(db,process.env)}, process.env)
      }
      catch { followup = 'review' }
    }
    return NextResponse.json({ ok: true, looked, results, followup })
  } catch (e) {
    console.error('[jarvis-call] cron falhou:', (e as Error)?.message)
    return NextResponse.json({ error: 'cron_failed' }, { status: 500 })
  }
}
