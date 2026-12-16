import { NextRequest, NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { createServerSupabase } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { localizeLeadTemplate } from '@/lib/lead-message-template'
import { requireLeadMessageLocale } from '@/lib/lead-message-locale'
import { renderTemplate } from '@/lib/template-render'
import { getBridgeForBuyer, postManualBridgeMessage } from '@/lib/wa-bridge'
import { canonicalSender, verifiedSequenceBridge } from '@/lib/sequence-batch'
import { checkSendRate } from '@/lib/send-guard'

export const maxDuration = 120
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const reply = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, {
  status, headers: { 'Cache-Control': 'private, no-store' },
})
// Stable recursively, so JSONB key ordering cannot invalidate a confirmation.
function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => JSON.stringify(k) + ':' + stable(v)).join(',') + '}'
  return JSON.stringify(value)
}

/** Own admin identity; narrowly confirmed, standalone manual send, never enroll. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let reserved = false
  let operation: string | undefined
  const unavailable = () => reply({ error: reserved ? 'reconcile_required' : 'unavailable',
    reconcile_required: reserved, ...(operation ? { operation_id: operation } : {}) }, 503)
  try {
    const session = await createServerSupabase()
    const { data: { user }, error: authError } = await session.auth.getUser()
    if (authError || !user) return reply({ error: 'Unauthorized' }, 401)
    const db = createAdminClient()
    const { data: me, error: adminError } = await db.from('buyers').select('is_admin').eq('auth_user_id', user.id).single()
    if (adminError) return unavailable()
    if (me?.is_admin !== true) return reply({ error: 'Forbidden' }, 403)
    const { id } = await params
    let input: Record<string, unknown>
    try { input = await request.json() } catch { return reply({ error: 'invalid_input' }, 400) }
    if (!input || typeof input !== 'object' || Array.isArray(input) || !UUID.test(id)
      || typeof input.buyer_id !== 'string' || !UUID.test(input.buyer_id)
      || typeof input.lead_id !== 'string' || !UUID.test(input.lead_id)
      || !['preview', 'send', 'status'].includes(String(input.action))) return reply({ error: 'invalid_input' }, 400)
    const keys = ['action', 'buyer_id', 'lead_id', ...(input.action === 'send'
      ? ['operation_id', 'confirmation', 'expected_digest', 'acknowledged_reply_at'] : [])]
    if (Object.keys(input).length !== keys.length || Object.keys(input).some(k => !keys.includes(k))) return reply({ error: 'invalid_input' }, 400)
    if (input.action === 'send') {
      if (typeof input.operation_id !== 'string' || !UUID.test(input.operation_id)
        || input.confirmation !== 'SEND_FIRST_MESSAGE_ONLY'
        || typeof input.expected_digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.expected_digest)
        || !(input.acknowledged_reply_at === null || (typeof input.acknowledged_reply_at === 'string'
          && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.test(input.acknowledged_reply_at)))) return reply({ error: 'invalid_input' }, 400)
      operation = input.operation_id
    }
    const readReceipt = () => db.from('admin_sequence_first_sends').select('operation_id,state,wa_message_id')
      .eq('sequence_id', id).eq('buyer_id', input.buyer_id).eq('lead_id', input.lead_id).maybeSingle()
    if (input.action === 'status') {
      const { data, error } = await readReceipt()
      if (error) return unavailable()
      return reply({ receipt: data, reconcile_required: data?.state === 'attempting', enrollments_changed: false })
    }
    const scope = { p_actor: user.id, p_buyer: input.buyer_id, p_lead: input.lead_id, p_sequence: id }
    const { data: snapshot, error: snapshotError } = await db.rpc('admin_first_send_snapshot', scope)
    if (snapshotError || !snapshot) return reply({ error: 'first_send_blocked_or_unavailable' }, 409)
    const locale = requireLeadMessageLocale(snapshot.lead)
    const template = await localizeLeadTemplate(db, snapshot.template, snapshot.lead)
    const body = renderTemplate(template.body, snapshot.lead, snapshot.buyer, locale)
    if (!body.trim() || body.length > 10000 || /\{[^{}]+\}/.test(body)) return reply({ error: 'invalid_rendered_content' }, 422)
    const bridge = await verifiedSequenceBridge(await getBridgeForBuyer(db, input.buyer_id))
    if (bridge.ownerBuyerId !== input.buyer_id) return reply({ error: 'sender_mismatch' }, 409)
    const to = canonicalSender(snapshot.lead.phone)
    const digest = createHash('sha256').update(stable({ snapshot, body, from: bridge.phone, to })).digest('hex')
    if (input.action === 'preview') return reply({ body, message_locale: locale, from_phone: bridge.phone,
      to_phone: to, digest, reply_at: snapshot.reply_at, messages_sent: false, enrollments_changed: false })
    // Preserve full microsecond timestamp from preview (no JS Date rounding).
    if (input.expected_digest !== digest || input.acknowledged_reply_at !== snapshot.reply_at) return reply({ error: 'confirmation_changed' }, 409)
    const rate = await checkSendRate(db, input.buyer_id)
    if (!rate.ok) return reply({ error: 'rate_limited' }, 429)
    reserved = true // A timed-out claim may have committed: do not retry it.
    const { data: claimed, error: claimError } = await db.rpc('claim_admin_first_send', { ...scope,
      p_operation: operation, p_snapshot: snapshot, p_body: body, p_from: bridge.phone, p_to: to, p_ack: input.acknowledged_reply_at })
    if (claimError) return unavailable()
    if (claimed !== true) return reply({ error: 'already_reserved', reconcile_required: true, operation_id: operation }, 409)
    // Recheck immediately before transport. Never release the reservation on failure.
    const { data: current, error: recheckError } = await db.rpc('admin_first_send_snapshot', scope)
    if (recheckError || stable(current) !== stable(snapshot)) return unavailable()
    const liveBridge = await verifiedSequenceBridge(await getBridgeForBuyer(db, input.buyer_id))
    if (liveBridge.ownerBuyerId !== bridge.ownerBuyerId || liveBridge.phone !== bridge.phone
      || liveBridge.url !== bridge.url || liveBridge.key !== bridge.key) return unavailable()
    // Same /send wire protocol as manual templates, but exactly ONE POST and no fallback.
    const response = await postManualBridgeMessage(liveBridge, to, body, 75000)
    const result = await response.json()
    if (!response.ok || result?.success !== true || typeof result.id !== 'string'
      || result.id.length < 1 || result.id.length > 512 || /\s/.test(result.id)) return unavailable()
    const { data: finished, error: finishError } = await db.rpc('finish_admin_first_send', { p_operation: operation, p_wa: result.id })
    if (finishError || finished !== true) return unavailable()
    const { data: verified, error: verifyError } = await readReceipt()
    if (verifyError || !verified || verified.operation_id !== operation || verified.state !== 'confirmed'
      || verified.wa_message_id !== result.id) return unavailable()
    return reply({ success: true, operation_id: operation, wa_message_id: result.id, enrollments_changed: false })
  } catch { return unavailable() }
}
