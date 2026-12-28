import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fakeDb } from './helpers/fake-billing-db'
import { DISPUTE_LOCK_SINCE, disputeLocksAccount, disputeNeedsAlert, lockDisputedAccount } from '../src/lib/dispute-lock'
import { CARD_STATEMENT_NAME, stripeFraudGuards, subscriptionProduct, suspendedPurchaseBlock } from '../src/lib/stripe-guards'
import { BILLING_EMAILS_SINCE, nameDraftInvoices, receiptEmail, renewalEmail, sendPendingReceipts, sendRenewalNotices } from '../src/lib/billing-notices'
import { nextRenewal } from '../src/lib/subscription-state'

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const NOW = Date.parse('2027-01-10T15:00:00Z')
const dispute = (over = {}) => ({ id: 'du_new', created: DISPUTE_LOCK_SINCE + 10, status: 'needs_response', ...over }) as any
const buyer = (over = {}) => ({ id: 'b1', name: 'Ana Lima', email: 'ana@example.com', is_admin: false, is_active: true, crm_subscription_id: 'sub_crm', stripe_customer_id: 'cus_1', ...over })

function fakeStripe(subs: any[], fail: Record<string, any> = {}) {
  const cancelled: string[] = []
  return {
    cancelled,
    subscriptions: {
      list: (query: any) => {
        const data = subs.filter(sub => (!query.customer || sub.customer === query.customer) && (query.status === 'all' || sub.status === query.status))
        return Object.assign(Promise.resolve({ data }), { async *[Symbol.asyncIterator]() { yield* data } })
      },
      retrieve: async (id: string) => subs.find(sub => sub.id === id) || Promise.reject(Object.assign(new Error('none'), { code: 'resource_missing' })),
      cancel: async (id: string) => { if (fail[id]) throw fail[id]; cancelled.push(id); subs.find(sub => sub.id === id).status = 'canceled' },
    },
  } as any
}
const sub = (id: string, over = {}) => ({ id, customer: 'cus_1', status: 'active', metadata: { buyer_id: 'b1' }, ...over })

test('todo Checkout pago exige 3DS, só cartão, sem Link, e recusa conta bloqueada', () => {
  assert.deepEqual(stripeFraudGuards, {
    payment_method_types: ['card'],
    payment_method_options: { card: { request_three_d_secure: 'any' } },
    wallet_options: { link: { display: 'never' } },
  })
  for (const file of ['checkout', 'checkout/subscription', 'subscription/upgrade-checkout', 'apolices/checkout', 'roteiro/checkout']) {
    const code = source(`src/app/api/${file}/route.ts`)
    assert.match(code, /\.\.\.stripeFraudGuards/, file)
    assert.match(code, /\.select\('[^']*is_active, is_admin'\)/, file)
    const block = code.indexOf('if (suspended) return suspended')
    assert.ok(block > 0 && block < code.indexOf('getStripe()'), `${file}: bloqueio vem antes de falar com a Stripe`)
  }
})

test('conta bloqueada recebe 403; conta antiga sem marcação e administrador compram', async () => {
  const blocked = await suspendedPurchaseBlock({ is_active: false, is_admin: false }, async () => 'es')
  assert.equal(blocked?.status, 403)
  assert.deepEqual(await blocked!.json(), { error: 'Cuenta suspendida. Habla con nuestro equipo para volver a comprar.', code: 'ACCOUNT_SUSPENDED' })
  for (const ok of [{ is_active: true }, { is_active: null }, { is_active: false, is_admin: true }]) assert.equal(await suspendedPurchaseBlock(ok), null)
})

test('nome na fatura cabe no limite e vai nos pacotes e nas assinaturas', async () => {
  assert.ok(`WDTLLC* ${CARD_STATEMENT_NAME}`.length <= 22)
  assert.match(source('src/app/api/checkout/route.ts'), /statement_descriptor_suffix: CARD_STATEMENT_NAME/)
  const calls: any[] = []
  const ok = await subscriptionProduct({ products: { create: async (input: any) => { calls.push(input); return { id: 'prod_1' } } } } as any, { name: 'CRM' })
  assert.deepEqual(ok, { product: 'prod_1' })
  assert.equal(calls[0].statement_descriptor, 'LEAD4PRODUCERS')
  const denied = await subscriptionProduct({ products: { create: async () => { throw new Error('permission') } } } as any, { name: 'CRM' })
  assert.deepEqual(denied, { product_data: { name: 'CRM' } }, 'sem permissão ainda vende')
})

test('disputa nova bloqueia a conta e cancela CRM e add-ons, sem tocar em assinatura de outro negócio', async () => {
  const db = fakeDb({ buyers: [buyer()], settings: [] })
  const stripe = fakeStripe([sub('sub_crm'), sub('sub_addon', { status: 'past_due' }), sub('sub_old', { status: 'canceled' }), sub('sub_casacor', { metadata: {} })])
  const result = await lockDisputedAccount(db, stripe, { dispute: dispute(), buyerId: 'b1', customerId: 'cus_1', now: NOW })
  assert.equal(result.outcome, 'locked')
  assert.deepEqual(stripe.cancelled.sort(), ['sub_addon', 'sub_crm'])
  assert.equal(db.tables.buyers[0].is_active, false)
  assert.equal(disputeNeedsAlert('charge.dispute.created', result), true)
})

test('disputas antigas (Paulo, Ivone, Sebastian), consultas do banco e disputas ganhas não travam nada', async () => {
  assert.equal(disputeLocksAccount(dispute({ created: Date.parse('2026-12-27T12:00:00Z') / 1000 })), false)
  assert.equal(disputeLocksAccount(dispute({ status: 'warning_needs_response' })), false)
  assert.equal(disputeLocksAccount(dispute({ status: 'won' })), false)
  assert.equal(disputeLocksAccount(dispute({ status: 'lost' })), true)
  const db = fakeDb({ buyers: [buyer()], settings: [] })
  const stripe = fakeStripe([sub('sub_crm')])
  const old = await lockDisputedAccount(db, stripe, { dispute: dispute({ created: DISPUTE_LOCK_SINCE - 1, status: 'lost' }), buyerId: 'b1', customerId: 'cus_1' })
  assert.equal(old.outcome, 'not_applicable')
  assert.equal(db.tables.buyers[0].is_active, true)
  assert.deepEqual(stripe.cancelled, [])
})

test('conta reativada pelo dono não é bloqueada de novo pela mesma disputa', async () => {
  const db = fakeDb({ buyers: [buyer()], settings: [] })
  const stripe = fakeStripe([sub('sub_crm')])
  const run = () => lockDisputedAccount(db, stripe, { dispute: dispute(), buyerId: 'b1', customerId: 'cus_1', now: NOW })
  await run()
  db.tables.buyers[0].is_active = true
  const again = await run()
  assert.equal(again.outcome, 'already_locked')
  assert.equal(db.tables.buyers[0].is_active, true)
  assert.equal(disputeNeedsAlert('charge.dispute.updated', again), false)
})

test('Stripe falhou: conta já fica bloqueada, a próxima tentativa termina, um aviso de falha e um de conclusão', async () => {
  const fail: Record<string, any> = { sub_crm: new Error('timeout') }
  const db = fakeDb({ buyers: [buyer()], settings: [] })
  const stripe = fakeStripe([sub('sub_crm')], fail)
  const run = () => lockDisputedAccount(db, stripe, { dispute: dispute(), buyerId: 'b1', customerId: 'cus_1', now: NOW })
  const first = await run()
  assert.equal(first.outcome, 'incomplete')
  assert.equal(db.tables.buyers[0].is_active, false)
  assert.equal(disputeNeedsAlert('charge.dispute.created', first), true)
  const second = await run()
  assert.equal(second.outcome, 'incomplete')
  assert.equal(disputeNeedsAlert('charge.dispute.created', second), false)
  delete fail.sub_crm
  const third = await run()
  assert.equal(third.outcome, 'locked')
  assert.deepEqual(stripe.cancelled, ['sub_crm'])
  assert.equal(disputeNeedsAlert('charge.dispute.created', third), true)
  assert.match(source('src/lib/chargeback-evidence.ts'), /'incomplete' \|\| lock\.outcome === 'in_progress'\) throw/)
})

test('eventos simultâneos não repetem o trabalho; administrador e cliente desconhecido não são bloqueados', async () => {
  const db = fakeDb({ buyers: [buyer({ is_admin: true })], settings: [{ key: 'dispute_lock:du_busy', value: { done: false, attempts: 1, started_at: new Date(NOW - 5_000).toISOString() } }] })
  const stripe = fakeStripe([sub('sub_crm')])
  const lock = (id: string, buyerId: string | null) => lockDisputedAccount(db, stripe, { dispute: dispute({ id }), buyerId, customerId: 'cus_1', now: NOW })
  assert.equal((await lock('du_busy', 'b1')).outcome, 'in_progress')
  assert.equal((await lock('du_admin', 'b1')).outcome, 'admin')
  assert.equal((await lock('du_none', null)).outcome, 'no_buyer')
  assert.equal(db.tables.buyers[0].is_active, true)
  assert.deepEqual(stripe.cancelled, [])
})

test('renovação do CRM chega ao cliente pelo cadastro da Stripe', () => {
  const code = source('src/lib/chargeback-evidence.ts')
  assert.match(code, /if \(!buyerId && customerId\) buyerId = await buyerFromCustomer\(db, customerId\)/)
  assert.match(code, /eq\('stripe_customer_id', customerId\)/)
})

const END = NOW / 1000 + 4 * 86_400
const live = (id: string, over: any = {}): any => sub(id, {
  cancel_at: null, cancel_at_period_end: false, metadata: { buyer_id: 'b1', plan: 'mensal' },
  items: { data: [{ current_period_end: END, quantity: 1, price: { unit_amount: 9900 } }] }, ...over,
})

test('quem cancelou pelo portal (cancel_at) não tem renovação', () => {
  assert.equal(nextRenewal(live('a')), END)
  assert.equal(nextRenewal(live('b', { cancel_at: END })), null)
  assert.equal(nextRenewal(live('c', { cancel_at_period_end: true })), null)
  assert.equal(nextRenewal(live('d', { cancel_at: END + 90 * 86_400 })), END, 'cancelamento só no ciclo seguinte ainda renova agora')
})

test('aviso de renovação sai uma vez, só para quem renova em até 7 dias e é cliente ativo', async () => {
  const db = fakeDb({ settings: [], buyers: [buyer(), buyer({ id: 'b2', email: 'bloqueado@example.com', is_active: false })] })
  const far = { data: [{ current_period_end: NOW / 1000 + 20 * 86_400, quantity: 1, price: { unit_amount: 9900 } }] }
  const stripe = fakeStripe([live('sub_ok'), live('sub_cancelada', { cancel_at: END }), live('sub_longe', { items: far }), live('sub_bloq', { metadata: { buyer_id: 'b2' } }), live('sub_casacor', { metadata: {} })])
  const mails: any[] = []
  const send = async (mail: any) => { mails.push(mail); return 're_1' }
  await sendRenewalNotices(db, stripe, send, NOW)
  await sendRenewalNotices(db, stripe, send, NOW)
  assert.deepEqual(mails.map(mail => [mail.to, mail.key]), [['ana@example.com', `billing_email:renewal:sub_ok:${END}`]])
  assert.match(mails[0].subject, /14 de janeiro de 2027: \$99\.00/)
  assert.match(mails[0].text, /portal da assinatura/)
  await sendRenewalNotices(db, fakeStripe([live('sub_depois', { cancel_at: END + 90 * 86_400 })]), send, NOW)
  assert.match(mails[1].text, /está cancelada e termina em .*2027\. Até lá ainda há cobrança/)
})

test('recibo sai uma vez por cobrança nova da Stripe, tenta de novo se falhar e nunca para compra antiga', async () => {
  const pay = (id: string, over = {}) => ({ id, buyer_id: 'b1', product_type: 'lead', quantity: 10, amount: 280, lead_language: 'pt', status: 'completed', created_at: '2027-01-10T14:00:00.000Z', stripe_session_id: 'cs_1', buyers: buyer(), ...over })
  const db = fakeDb({ settings: [], payments: [pay('p1'), pay('p_antigo', { created_at: '2026-12-28T02:49:26.000Z' }), pay('p_manual', { stripe_session_id: null }), pay('p_pendente', { status: 'pending' })] })
  const mails: any[] = []
  let down = true
  const send = async (mail: any) => { if (down) throw new Error('fora do ar'); mails.push(mail); return 're_2' }
  assert.deepEqual(await sendPendingReceipts(db, send, NOW), { sent: 0, failed: 1 })
  down = false
  assert.deepEqual(await sendPendingReceipts(db, send, NOW), { sent: 1, failed: 0 })
  assert.deepEqual(await sendPendingReceipts(db, send, NOW), { sent: 0, failed: 0 })
  assert.deepEqual(mails.map(mail => mail.key), ['billing_email:receipt:p1'])
  // Logo após a publicação a janela de 3 dias alcança a cobrança da Ivone: a data de corte segura.
  const launch = fakeDb({ settings: [], payments: [pay('p_antigo', { created_at: '2026-12-28T02:49:26.000Z' })] })
  assert.deepEqual(await sendPendingReceipts(launch, send, Date.parse(BILLING_EMAILS_SINCE) + 3_600_000), { sent: 0, failed: 0 })
})

test('e-mails nos três idiomas trazem valor, nome na fatura e não deixam HTML do cadastro passar', () => {
  const payment = { id: 'p', buyer_id: 'b1', product_type: 'crm', quantity: 1, amount: 99, lead_language: null, created_at: '2027-01-10T14:00:00.000Z' }
  for (const [locale, word] of [['pt', 'mensal'], ['en', 'monthly'], ['es', 'mensual']] as const) {
    const receipt = receiptEmail(payment, '<b>Ana</b>', locale)
    const renewal = renewalEmail({ name: 'Ana', plan: 'mensal', addon: null, amount: 99, renewsAt: END }, locale)
    for (const mail of [receipt, renewal]) {
      assert.match(mail.text, /\$99\.00/); assert.match(mail.text, /LEAD4PRODUCERS/); assert.match(mail.text, new RegExp(word)); assert.match(mail.text, /dashboard\/credits/)
    }
    assert.doesNotMatch(receipt.html, /<b>Ana/)
    const last = renewalEmail({ name: 'Ana', plan: 'mensal', addon: null, amount: 99, renewsAt: END, endsAt: END + 90 * 86_400 }, locale)
    assert.match(last.text, /WhatsApp/)
    assert.doesNotMatch(last.text, /não precisa fazer nada|nothing to do|no tienes que hacer nada|uma cobrança|one charge|un cobro/)
  }
})

test('renovação leva o nome na fatura; fatura de outro negócio da conta não é tocada e uma falha não para as outras', async () => {
  const draft = (id: string, buyer_id?: string, statement_descriptor: string | null = null) => ({ id, statement_descriptor, parent: { subscription_details: { metadata: buyer_id ? { buyer_id } : {} } } })
  const updates: any[] = []
  const stripe: any = { invoices: {
    list: (query: any) => { assert.equal(query.status, 'draft'); return (async function* () { yield draft('in_erro', 'b1'); yield draft('in_ok', 'b1'); yield draft('in_router4ai'); yield draft('in_feita', 'b1', 'LEAD4PRODUCERS'); yield { id: 'in_avulsa', parent: null } })() },
    update: async (id: string, params: any) => { if (id === 'in_erro') throw new Error('x'); updates.push([id, params]) },
  } }
  assert.deepEqual(await nameDraftInvoices(stripe), { named: 1, failed: 1 })
  assert.deepEqual(updates, [['in_ok', { statement_descriptor: 'LEAD4PRODUCERS' }]])
})

test('cron de cobrança está agendado e exige o segredo', () => {
  assert.ok(JSON.parse(source('vercel.json')).crons.some((cron: any) => cron.path === '/api/cron/billing-notices'))
  assert.match(source('src/app/api/cron/billing-notices/route.ts'), /CRON_SECRET/)
})
