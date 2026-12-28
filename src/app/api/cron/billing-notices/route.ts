import { NextRequest, NextResponse } from 'next/server'
import { sendPendingReceipts, sendRenewalNotices } from '@/lib/billing-notices'
import { getStripe } from '@/lib/stripe'
import { createAdminClient } from '@/lib/supabase/admin'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

/** GET /api/cron/billing-notices — recibo de cada cobrança e aviso antes de renovar. */
export async function GET(request: NextRequest) {
  if (!process.env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const db = createAdminClient()
  const [receipts, renewals] = await Promise.allSettled([
    sendPendingReceipts(db),
    (async () => sendRenewalNotices(db, getStripe()))(),
  ])
  const read = (result: PromiseSettledResult<unknown>) =>
    result.status === 'fulfilled' ? result.value : { error: result.reason?.message || String(result.reason) }
  const body = { receipts: read(receipts), renewals: read(renewals) }
  console.log('[Cron billing-notices]', JSON.stringify(body))
  const failed = receipts.status === 'rejected' || renewals.status === 'rejected'
  return NextResponse.json(body, { status: failed ? 500 : 200 })
}
