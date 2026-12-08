import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { runCron } from '@/lib/vendedor247/runtime'

export const maxDuration = 120

/** Minuto a minuto: responde fila esquecida, manda follow-ups (2 h/24 h) e lembretes de demo. */
export async function GET(request: NextRequest) {
  const secret = (process.env.CRON_SECRET || '').trim()
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    return NextResponse.json(await runCron(createAdminClient() as any))
  } catch (e) {
    console.error('[V247] cron falhou:', (e as Error)?.message)
    return NextResponse.json({ error: 'cron_failed' }, { status: 500 })
  }
}
