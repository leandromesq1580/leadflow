import type Stripe from 'stripe'
import { Resend } from 'resend'
import type { createAdminClient } from './supabase/admin'
import { localeDoBuyer, trad, type BuyerLocale } from './buyer-locale'
import { CRM_PLAN_LIST, getCrmPlan } from './crm-plans'
import { formatFloridaDateTime } from './florida-time'
import { notifyAdmins } from './notifications'
import { CARD_STATEMENT_NAME } from './stripe-guards'
import { nextRenewal, subscriptionState } from './subscription-state'

type Db = ReturnType<typeof createAdminClient>
type Copy = { subject: string; text: string; html: string }
export type SendBillingEmail = (mail: Copy & { to: string; key: string }) => Promise<string>

/**
 * RECIBO E AVISO DE RENOVAÇÃO (28/12/2026). Nenhuma das cobranças recentes tinha recibo, e
 * renovação caía sem aviso: o cliente via um nome desconhecido na fatura e contestava.
 * Só compras a partir daqui; cobrança antiga não recebe recibo atrasado.
 */
export const BILLING_EMAILS_SINCE = '2026-12-28T17:00:00.000Z'
export const RENEWAL_NOTICE_DAYS = 7
const RECEIPT_WINDOW_MS = 3 * 86_400_000
const MAX_ATTEMPTS = 6
const BILLING_URL = 'https://lead4producers.com/dashboard/credits'
const SUPPORT_URL = 'https://wa.me/17867442126'

const usd = (amount: number) => amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const day = (value: string | number, locale: BuyerLocale) =>
  formatFloridaDateTime(value, locale, { day: 'numeric', month: 'long', year: 'numeric' })
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

function layout(greeting: string, intro: string, rows: [string, string][], closing: string[], links: [string, string][]): Pick<Copy, 'text' | 'html'> {
  const text = [greeting, '', intro, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', ...closing, '', ...links.map(([k, v]) => `${k}: ${v}`), '', 'Lead4Producers · WDT AI Agency LLC'].join('\n')
  const p = (value: string) => `<p style="margin:0 0 16px">${escapeHtml(value)}</p>`
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:560px">
${p(greeting)}${p(intro)}
<table style="border-collapse:collapse;width:100%;margin:0 0 16px">${rows.map(([k, v]) => `<tr><td style="padding:8px 12px 8px 0;border-bottom:1px solid #e5e7eb;color:#6b7280">${escapeHtml(k)}</td><td style="padding:8px 0;border-bottom:1px solid #e5e7eb"><strong>${escapeHtml(v)}</strong></td></tr>`).join('')}</table>
${closing.map(p).join('')}
<p style="margin:0 0 16px">${links.map(([k, v]) => `<a href="${escapeHtml(v)}" style="color:#4f46e5">${escapeHtml(k)}</a>`).join(' &nbsp;·&nbsp; ')}</p>
<p style="margin:24px 0 0;color:#6b7280;font-size:13px">Lead4Producers · WDT AI Agency LLC</p>
</div>`
  return { text, html }
}

type Payment = { id: string; buyer_id: string; product_type: string; quantity: number; amount: number | string; lead_language: string | null; created_at: string }

const ADDON: Record<string, [string, string, string]> = {
  apolices: ['Gestão de Apólices', 'Policy Management', 'Gestión de Pólizas'],
  ia_ligacao: ['IA na Ligação', 'AI on Calls', 'IA en la Llamada'],
}
const PLAN: Record<string, [string, string, string]> = {
  mensal: ['mensal', 'monthly', 'mensual'],
  trimestral: ['trimestral', 'quarterly', 'trimestral'],
  semestral: ['semestral', 'semi-annual', 'semestral'],
  anual: ['anual', 'annual', 'anual'],
}

function subscriptionName(locale: BuyerLocale, input: { plan?: string | null; addon?: string | null }): string {
  const T = trad(locale)
  if (input.addon && ADDON[input.addon]) return T(...ADDON[input.addon])
  const plan = input.plan && PLAN[input.plan]
  return plan ? `CRM Pro (${T(...plan)})` : T('Assinatura Lead4Producers', 'Lead4Producers subscription', 'Suscripción Lead4Producers')
}

function purchaseName(payment: Payment, locale: BuyerLocale): string {
  const T = trad(locale)
  if (payment.product_type === 'crm') {
    const cents = Math.round(Number(payment.amount) * 100)
    const plan = CRM_PLAN_LIST.find(item => item.amountCents === cents)?.key
    const addon = cents === 3900 ? 'apolices' : cents === 4900 ? 'ia_ligacao' : null
    return subscriptionName(locale, { plan, addon })
  }
  const kind = payment.product_type === 'cold_lead'
    ? T('leads frios', 'cold leads', 'leads fríos') : T('leads exclusivos', 'exclusive leads', 'leads exclusivos')
  const language = payment.lead_language === 'es' ? T('em espanhol', 'in Spanish', 'en español') : T('em português', 'in Portuguese', 'en portugués')
  return `${payment.quantity} ${kind} ${language}`
}

export function receiptEmail(payment: Payment, name: string | null, locale: BuyerLocale): Copy {
  const T = trad(locale)
  const recurring = payment.product_type === 'crm'
  const first = name?.trim().split(/\s+/)[0]
  return {
    subject: T(`Recibo da sua compra no Lead4Producers: ${usd(Number(payment.amount))}`, `Your Lead4Producers receipt: ${usd(Number(payment.amount))}`, `Recibo de tu compra en Lead4Producers: ${usd(Number(payment.amount))}`),
    ...layout(
      first ? T(`Olá, ${first}.`, `Hello, ${first}.`, `Hola, ${first}.`) : T('Olá.', 'Hello.', 'Hola.'),
      T('Recebemos o seu pagamento. Estes são os dados da compra:', 'We received your payment. Here are the details:', 'Recibimos tu pago. Estos son los datos de la compra:'),
      [
        [T('Compra', 'Purchase', 'Compra'), purchaseName(payment, locale)],
        [T('Valor', 'Amount', 'Importe'), usd(Number(payment.amount))],
        [T('Data', 'Date', 'Fecha'), day(payment.created_at, locale)],
        [T('Nome na fatura do cartão', 'Name on your card statement', 'Nombre en el estado de cuenta'), `${CARD_STATEMENT_NAME} ${T('ou', 'or', 'o')} WDT`],
      ],
      [
        ...(recurring ? [T('Esta compra é de uma assinatura. No portal da assinatura, que você abre na página de cobrança, dá para ver se a renovação automática está ativa e cancelar a próxima cobrança.', 'This purchase is a subscription. In the subscription portal, which you open from the billing page, you can see whether automatic renewal is active and cancel the next charge.', 'Esta compra es de una suscripción. En el portal de la suscripción, que abres desde la página de facturación, puedes ver si la renovación automática está activa y cancelar el próximo cobro.')] : []),
        T('Não reconhece esta compra? Fale com a gente antes de falar com o banco: resolvemos direto com você.', 'Don’t recognize this purchase? Talk to us before calling your bank and we will sort it out with you.', '¿No reconoces esta compra? Habla con nosotros antes de llamar al banco y lo resolvemos contigo.'),
      ],
      [[T('Página de cobrança', 'Billing page', 'Página de facturación'), BILLING_URL], [T('Falar no WhatsApp', 'Message us on WhatsApp', 'Hablar por WhatsApp'), SUPPORT_URL]],
    ),
  }
}

export function renewalEmail(renewal: { name: string | null; plan: string | null; addon: string | null; amount: number; renewsAt: number; endsAt?: number | null }, locale: BuyerLocale): Copy {
  const T = trad(locale)
  const date = day(renewal.renewsAt * 1000, locale)
  const end = renewal.endsAt ? day(renewal.endsAt * 1000, locale) : null // cancelada, mas com cobrança antes do término
  const first = renewal.name?.trim().split(/\s+/)[0]
  return {
    subject: T(`Sua assinatura renova em ${date}: ${usd(renewal.amount)}`, `Your subscription renews on ${date}: ${usd(renewal.amount)}`, `Tu suscripción se renueva el ${date}: ${usd(renewal.amount)}`),
    ...layout(
      first ? T(`Olá, ${first}.`, `Hello, ${first}.`, `Hola, ${first}.`) : T('Olá.', 'Hello.', 'Hola.'),
      end ? T(`Sua assinatura do Lead4Producers está cancelada e termina em ${end}. Até lá ainda há cobrança, e a próxima é esta:`, `Your Lead4Producers subscription is canceled and ends on ${end}. Charges continue until then, and this is the next one:`, `Tu suscripción de Lead4Producers está cancelada y termina el ${end}. Hasta entonces sigue habiendo cobros, y el próximo es este:`)
        : T('Sua assinatura do Lead4Producers vai renovar em breve. Se quiser continuar, não precisa fazer nada.', 'Your Lead4Producers subscription is about to renew. If you want to continue, there is nothing to do.', 'Tu suscripción de Lead4Producers se renovará pronto. Si quieres continuar, no tienes que hacer nada.'),
      [
        [T('Assinatura', 'Subscription', 'Suscripción'), subscriptionName(locale, renewal)],
        [T('Valor', 'Amount', 'Importe'), usd(renewal.amount)],
        [T('Data da cobrança', 'Charge date', 'Fecha del cobro'), date],
        [T('Nome na fatura do cartão', 'Name on your card statement', 'Nombre en el estado de cuenta'), `${CARD_STATEMENT_NAME} ${T('ou', 'or', 'o')} WDT`],
      ],
      [end ? T(`Não quer essa cobrança? Fale com a gente no WhatsApp antes de ${date}.`, `Don’t want this charge? Message us on WhatsApp before ${date}.`, `¿No quieres este cobro? Escríbenos por WhatsApp antes del ${date}.`)
        : T(`Não quer renovar? Cancele antes de ${date} no portal da assinatura, que você abre na página de cobrança. O acesso já pago continua até o fim do período.`, `Don’t want to renew? Cancel before ${date} in the subscription portal, which you open from the billing page. Access you already paid for continues until the end of the period.`, `¿No quieres renovar? Cancela antes del ${date} en el portal de la suscripción, que abres desde la página de facturación. El acceso ya pagado continúa hasta el final del período.`)],
      [[T('Página de cobrança', 'Billing page', 'Página de facturación'), BILLING_URL], [T('Falar no WhatsApp', 'Message us on WhatsApp', 'Hablar por WhatsApp'), SUPPORT_URL]],
    ),
  }
}

async function sendWithResend(mail: Parameters<SendBillingEmail>[0]): Promise<string> {
  const key = (process.env.RESEND_API_KEY || '').trim()
  const from = [process.env.RESEND_FROM_EMAIL, process.env.EMAIL_CAMPAIGNS_FROM_EMAIL, process.env.EMAIL_RECRUIT_FROM_EMAIL]
    .map(value => (value || '').trim()).map(value => value.match(/<([^<>]+)>$/)?.[1] || value)
    .find(value => value.includes('@') && !value.endsWith('resend.dev'))
  if (!key || !from) throw new Error('remetente de e-mail não configurado')
  const result = await new Resend(key).emails.send(
    { from: `Lead4Producers <${from}>`, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html },
    { idempotencyKey: mail.key },
  )
  if (result.error || !result.data?.id) throw new Error(result.error?.message || 'provedor não confirmou o envio')
  return result.data.id
}

type Row = { status?: 'sent' | 'pending' | 'failed'; attempts?: number }
type Item = { key: string; label: string; to: string; copy: () => Promise<Copy> }

/** Envia cada item uma vez. A chave guarda o resultado; a mesma chave no provedor impede
 *  duplicata se o processo cair entre enviar e gravar. */
async function deliver(db: Db, items: Item[], send: SendBillingEmail) {
  const counts = { sent: 0, failed: 0 }
  if (!items.length) return counts
  const { data, error } = await db.from('settings').select('key, value').in('key', items.map(item => item.key))
  if (error) throw error
  const saved = new Map((data || []).map(row => [String(row.key), (row.value || {}) as Row]))
  for (const item of items) {
    const row = saved.get(item.key)
    if (row?.status === 'sent' || row?.status === 'failed') continue
    const attempts = (row?.attempts || 0) + 1
    let value: Record<string, unknown>
    try {
      const id = await send({ ...(await item.copy()), to: item.to, key: item.key })
      value = { status: 'sent', attempts, to: item.to, provider_id: id, sent_at: new Date().toISOString() }
      counts.sent++
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = attempts >= MAX_ATTEMPTS ? 'failed' : 'pending'
      value = { status, attempts, to: item.to, error: message }
      counts.failed++
      console.error(`[Billing email] ${item.key}: ${message}`)
      if (status === 'failed') await notifyAdmins(`⚠️ *E-mail de cobrança não saiu*\n${item.label}\nMotivo: ${message}`)
    }
    const { error: saveError } = await db.from('settings').upsert({ key: item.key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' })
    if (saveError) throw saveError
  }
  return counts
}

export async function sendPendingReceipts(db: Db, send: SendBillingEmail = sendWithResend, now = Date.now()) {
  const since = new Date(Math.max(Date.parse(BILLING_EMAILS_SINCE), now - RECEIPT_WINDOW_MS)).toISOString()
  const { data, error } = await db.from('payments')
    .select('id, buyer_id, product_type, quantity, amount, lead_language, created_at, stripe_session_id, buyers(name, email)')
    .eq('status', 'completed').gte('created_at', since).order('created_at', { ascending: true }).limit(200)
  if (error) throw error
  const items: Item[] = []
  for (const row of data || []) {
    // Só cobrança real da Stripe: Checkout (cs_) ou fatura de assinatura (in_).
    if (!/^(cs|in)_/.test(row.stripe_session_id || '') || Number(row.amount) <= 0) continue
    const buyer = (Array.isArray(row.buyers) ? row.buyers[0] : row.buyers) as { name: string | null; email: string | null } | null
    if (!buyer?.email) continue
    items.push({
      key: `billing_email:receipt:${row.id}`, to: buyer.email, label: `Recibo de ${usd(Number(row.amount))} para ${buyer.name || buyer.email}`,
      copy: async () => receiptEmail(row as Payment, buyer.name, await localeDoBuyer(db, row.buyer_id)),
    })
  }
  return deliver(db, items, send)
}

export async function sendRenewalNotices(db: Db, stripe: Pick<Stripe, 'subscriptions'>, send: SendBillingEmail = sendWithResend, now = Date.now()) {
  const due: { sub: Stripe.Subscription; buyerId: string; renewsAt: number; amount: number }[] = []
  for await (const sub of stripe.subscriptions.list({ status: 'active', limit: 100 })) {
    const buyerId = sub.metadata?.buyer_id // sem ele, a assinatura é de outro negócio da mesma conta
    const renewsAt = nextRenewal(sub)
    if (!buyerId || !renewsAt) continue
    const wait = renewsAt * 1000 - now
    if (wait <= 0 || wait > RENEWAL_NOTICE_DAYS * 86_400_000) continue
    const cents = sub.items.data.reduce((sum, item) => sum + (item.price.unit_amount || 0) * (item.quantity || 1), 0)
    if (cents > 0) due.push({ sub, buyerId, renewsAt, amount: cents / 100 })
  }
  if (!due.length) return { sent: 0, failed: 0 }
  const { data, error } = await db.from('buyers').select('id, name, email, is_active').in('id', due.map(item => item.buyerId))
  if (error) throw error
  const buyers = new Map((data || []).map(buyer => [buyer.id as string, buyer]))
  const items: Item[] = []
  for (const { sub, buyerId, renewsAt, amount } of due) {
    const buyer = buyers.get(buyerId)
    if (!buyer?.email || buyer.is_active === false) continue
    items.push({
      key: `billing_email:renewal:${sub.id}:${renewsAt}`, to: buyer.email, label: `Aviso de renovação de ${usd(amount)} para ${buyer.name || buyer.email}`,
      copy: async () => renewalEmail({ name: buyer.name, plan: getCrmPlan(sub.metadata?.plan)?.key || null, addon: sub.metadata?.addon || null, amount, renewsAt, endsAt: subscriptionState(sub).endsAt }, await localeDoBuyer(db, buyerId)),
    })
  }
  return deliver(db, items, send)
}

/**
 * Nome na fatura do cartão das RENOVAÇÕES. As assinaturas vendidas antes de 28/12/2026 usam
 * produto criado pelo Checkout, que a Stripe não deixa alterar. A fatura de renovação fica
 * cerca de uma hora em rascunho antes de cobrar, e o texto dela vale mais que o do produto.
 */
export async function nameDraftInvoices(stripe: Pick<Stripe, 'invoices'>) {
  const counts = { named: 0, failed: 0 }
  for await (const invoice of stripe.invoices.list({ status: 'draft', limit: 100 })) {
    // sem buyer_id a fatura é de outro negócio da mesma conta Stripe
    if (!invoice.id || invoice.statement_descriptor || !invoice.parent?.subscription_details?.metadata?.buyer_id) continue
    try {
      await stripe.invoices.update(invoice.id, { statement_descriptor: CARD_STATEMENT_NAME })
      counts.named++
    } catch (error) {
      counts.failed++
      console.error(`[Billing] nome na fatura ${invoice.id}:`, error instanceof Error ? error.message : error)
    }
  }
  return counts
}
