import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as ts from 'typescript'
import { nextRenewal, planChangeBlocked, renewalNotice, subscriptionState } from '../src/lib/subscription-state'

const day = (iso: string) => Date.parse(`${iso}T17:00:00Z`) / 1000
const PERIOD_END = day('2027-01-23')
const sub = (over: Record<string, unknown> = {}) => ({
  id: 'sub_1', status: 'active', cancel_at: null, cancel_at_period_end: false, metadata: { plan: 'semestral' },
  items: { data: [{ id: 'si_1', current_period_start: day('2026-07-23'), current_period_end: PERIOD_END, price: { unit_amount: 41400, product: 'prod_1', recurring: { interval: 'month', interval_count: 6 } } }] },
  ...over,
}) as any
const renewing = sub()
const portalCanceled = sub({ cancel_at: PERIOD_END }) // como o portal grava, conferido na Stripe em 28/12/2026
const adminCanceled = sub({ cancel_at_period_end: true })
const endsLater = sub({ cancel_at: day('2027-07-23') }) // caso Ivone: término depois da próxima cobrança
const ended = sub({ status: 'canceled', ended_at: day('2026-10-05'), cancel_at: day('2026-10-05') }) // virou cortesia depois, com o id antigo na conta

test('cancelamento do portal, do admin e com término futuro são lidos corretamente', () => {
  assert.deepEqual(subscriptionState(renewing), { endsAt: null, nextCharge: PERIOD_END, endedAt: null })
  assert.deepEqual(subscriptionState(portalCanceled), { endsAt: PERIOD_END, nextCharge: null, endedAt: null })
  assert.deepEqual(subscriptionState(adminCanceled), { endsAt: PERIOD_END, nextCharge: null, endedAt: null })
  assert.deepEqual(subscriptionState(endsLater), { endsAt: day('2027-07-23'), nextCharge: PERIOD_END, endedAt: null })
  assert.deepEqual(subscriptionState(sub({ status: 'canceled', ended_at: day('2026-12-01') })), { endsAt: null, nextCharge: null, endedAt: day('2026-12-01') })
  assert.deepEqual(subscriptionState(sub({ items: { data: [] }, current_period_end: PERIOD_END })), { endsAt: null, nextCharge: PERIOD_END, endedAt: null })
  assert.equal(nextRenewal(renewing), PERIOD_END)
  assert.equal(nextRenewal(endsLater), PERIOD_END)
  for (const s of [portalCanceled, adminCanceled, sub({ status: 'past_due' }), sub({ status: 'trialing' })]) assert.equal(nextRenewal(s), null)
})

test('texto diz a verdade nos três idiomas, inclusive quando não sabemos', () => {
  assert.equal(renewalNotice('sub_1', subscriptionState(renewing), 'pt'), null)
  assert.match(renewalNotice('sub_1', subscriptionState(portalCanceled), 'pt')!.detail, /Não haverá nova cobrança do CRM Pro; seu acesso continua até 23\/01\/2027/)
  assert.match(renewalNotice('sub_1', subscriptionState(portalCanceled), 'en')!.detail, /no new CRM Pro charge; your access continues until 01\/23\/2027/)
  assert.match(renewalNotice('sub_1', subscriptionState(portalCanceled), 'es')!.title, /cancelada/)
  const later = renewalNotice('sub_1', subscriptionState(endsLater), 'pt')!
  assert.match(later.title, /23\/07\/2027/)
  assert.match(later.detail, /ainda há cobrança: a próxima é em 23\/01\/2027/)
  assert.match(renewalNotice('sub_1', null, 'pt')!.title, /Não conseguimos consultar/)
  assert.match(renewalNotice('apple:123', null, 'pt')!.detail, /Ajustes do iPhone/)
  for (const id of [null, undefined, '']) assert.match(renewalNotice(id, null, 'pt')!.title, /Sem cobrança automática/)
  assert.match(renewalNotice('sub_1', subscriptionState(ended), 'pt')!.title, /Sem cobrança automática/)
  for (const locale of ['pt', 'en', 'es'] as const) assert.match(planChangeBlocked(PERIOD_END, locale), /2027/)
})

// Executa as telas e rotas reais com serviços de mentira. Nada fala com a Stripe ou o banco.
const root = path.resolve(import.meta.dirname, '..')
const nodeRequire = createRequire(import.meta.url)
function load(file: string, deps: Record<string, unknown>): any {
  const js = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', js)((name: string) => {
    if (Object.hasOwn(deps, name)) return deps[name]
    if (!name.startsWith('@/') && !name.startsWith('.')) return nodeRequire(name)
    const base = name.startsWith('@/') ? `src/${name.slice(2)}` : path.relative(root, path.resolve(root, path.dirname(file), name))
    const found = ['.tsx', '.ts'].map(ext => base + ext).find(p => existsSync(path.join(root, p)))
    assert.ok(found, `módulo sem substituto: ${name}`)
    return load(found!, deps)
  }, mod, mod.exports)
  return mod.exports
}
const BUYER = { id: 'b1', name: 'Ana Lima', email: 'ana@example.com', crm_plan: 'pro', is_active: true, is_admin: false, stripe_customer_id: 'cus_1', crm_subscription_id: 'sub_1', crm_subscription_status: 'active' }
function world(subscription: any, buyer: any = BUYER, locale = 'pt') {
  const writes: string[] = []
  const checkouts: any[] = []
  const query = (table: string): any => new Proxy({}, { get: (_t, name) => {
    const rows = table === 'buyers' ? [buyer] : []
    if (name === 'then') return (ok: any) => Promise.resolve({ data: rows, error: null }).then(ok)
    if (name === 'single' || name === 'maybeSingle') return async () => ({ data: rows[0] || null, error: null })
    if (name === 'update') writes.push(`db:${table}`)
    return () => query(table)
  } })
  const record = (name: string, value: any) => async () => { writes.push(name); return value }
  const stripe = {
    subscriptions: { retrieve: async () => { if (!subscription) throw new Error('fora do ar'); return subscription }, update: record('subscriptions.update', {}) },
    products: { retrieve: async () => ({ active: true }), create: record('products.create', { id: 'prod_2' }) },
    customers: { create: record('customers.create', { id: 'cus_1' }) },
    coupons: { create: record('coupons.create', { id: 'co_1' }) },
    checkout: { sessions: { create: async (input: any) => { writes.push('checkout.create'); checkouts.push(input); return { url: 'https://checkout.example' } } } },
  }
  const deps: Record<string, unknown> = {
    react: React, 'react/jsx-runtime': nodeRequire('react/jsx-runtime'),
    'next/server': { NextResponse: Response },
    'next/link': ({ children, ...props }: any) => React.createElement('a', props, children),
    'next/navigation': { redirect: (to: string) => { throw new Error(`redirect ${to}`) }, useRouter: () => ({ push() {} }) },
    '@/lib/stripe': { getStripe: () => stripe },
    '@/lib/locale': { getLocale: async () => locale },
    '@/lib/i18n-client': { useT: () => ({ _locale: locale, sidebar: {} }) },
    '@/lib/supabase/server': { createServerSupabase: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'auth' } } }) } }) },
    '@/lib/supabase/admin': { createAdminClient: () => ({ from: query }) },
    '@/lib/policies': { hasAcceptedCurrentPolicy: async () => true },
    '@/lib/checkout-policy': { checkoutPolicyMetadata: async () => ({}), stripeTermsConsent: () => ({}) },
    '@/lib/stripe-guards': { stripeFraudGuards: {}, subscriptionProduct: async () => ({ product: 'prod_2' }), suspendedPurchaseBlock: async () => null },
    '@/lib/sales-team-pricing': { NO_TEAM_PRICING: {}, readSalesTeamPricing: async () => ({}), purchaseUnitPrice: () => ({ unitPriceCents: 100 }) },
    '@/lib/lead-pricing': { readPricingCatalogOrDefault: async () => ({ lead: { packages: [] }, cold_lead: { packages: [] } }), coldStockByLanguage: async () => ({ pt: 0, es: 0 }) },
    './settings-form': { SettingsForm: () => null },
  }
  return { deps, writes, checkouts }
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
async function page(file: string, subscription: any, buyer: any = BUYER, locale = 'pt') {
  const Page = load(file, world(subscription, buyer, locale).deps).default
  return text(renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) })))
}
const SCREENS = { creditos: 'src/app/dashboard/credits/page.tsx', configuracoes: 'src/app/dashboard/settings/page.tsx', planos: 'src/app/dashboard/planos/page.tsx' }

test('Créditos, Configurações e Planos mostram o cancelamento feito no portal', async () => {
  for (const [name, file] of Object.entries(SCREENS)) {
    for (const canceled of [portalCanceled, adminCanceled]) {
      const html = await page(file, canceled)
      assert.match(html, /Renovação automática cancelada/, name)
      assert.match(html, /23\/01\/2027/, name)
      assert.doesNotMatch(html, /[Rr]enovação automática (ativa|ativada)\b|tem renovação automática/, name)
    }
    const active = await page(file, renewing)
    assert.match(active, /[Rr]enovação automática/, name)
    assert.doesNotMatch(active, /cancelada|Termina em/, name)
    const unknown = await page(file, null)
    assert.match(unknown, /Não conseguimos consultar a renovação/, name)
    assert.doesNotMatch(unknown, /[Rr]enovação automática (ativa|ativada)\b|tem renovação automática/, name)
    assert.match(await page(file, endsLater), /ainda há cobrança: a próxima é em 23\/01\/2027/, name)
    assert.match(await page(file, portalCanceled, BUYER, 'en'), /Automatic renewal canceled/, name)
  }
})

test('Créditos: grade de troca só aparece para quem renova; cortesia não diz que renova', async () => {
  assert.match(await page(SCREENS.creditos, renewing), /Trocar para este/)
  const canceled = await page(SCREENS.creditos, portalCanceled)
  assert.doesNotMatch(canceled, /Trocar para este/)
  assert.match(canceled, /cancelada não troca de plano/)
  assert.match(canceled, /Abrir portal da assinatura/)
  const courtesies = [await page(SCREENS.creditos, null, { ...BUYER, crm_subscription_id: null })]
  for (const file of Object.values(SCREENS)) courtesies.push(await page(file, ended))
  for (const html of courtesies) {
    assert.match(html, /Sem cobrança automática/)
    assert.doesNotMatch(html, /Renovação automática ativa|Trocar para este|2026|reative no portal/)
  }
  for (const file of Object.values(SCREENS)) {
    const apple = await page(file, null, { ...BUYER, crm_subscription_id: 'apple:200' })
    assert.match(apple, /Ajustes do iPhone/)
    assert.match(apple, /Faturas e cartão/, 'complementos e faturas da Stripe continuam acessíveis')
    assert.doesNotMatch(apple, /portal da assinatura|Trocar para este|Gerenciar ou cancelar/)
  }
})

test('servidor recusa a troca em assinatura cancelada sem mexer em nada', async () => {
  const change = async (subscription: any, plan: string, locale = 'pt') => {
    const { deps, writes, checkouts } = world(subscription, BUYER, locale)
    const res: Response = await load('src/app/api/subscription/upgrade-checkout/route.ts', deps).POST(new Request('https://x', { method: 'POST', body: JSON.stringify({ plan }) }))
    return { status: res.status, body: await res.json() as any, writes, checkouts }
  }
  for (const canceled of [portalCanceled, adminCanceled, endsLater]) for (const plan of ['mensal', 'anual']) {
    const { status, body, writes } = await change(canceled, plan)
    assert.equal(status, 409)
    assert.equal(body.code, 'SUBSCRIPTION_CANCELED')
    assert.match(body.error, /cancelada não troca de plano/)
    assert.deepEqual(writes, [])
  }
  assert.match((await change(portalCanceled, 'mensal', 'en')).body.error, /can’t change plans/)
  const apple = world(null, { ...BUYER, crm_subscription_id: 'apple:200' })
  const refused: Response = await load('src/app/api/subscription/upgrade-checkout/route.ts', apple.deps).POST(new Request('https://x', { method: 'POST', body: '{"plan":"mensal"}' }))
  assert.deepEqual([refused.status, apple.writes], [400, []])
  const down = await change(renewing, 'mensal')
  assert.deepEqual([down.status, down.body.switched], [200, true])
  assert.ok(down.writes.includes('subscriptions.update'))
  const up = await change(renewing, 'anual')
  assert.equal(up.status, 200)
  assert.ok(up.writes.includes('checkout.create'))
  const minutes = (up.checkouts[0].expires_at - Date.now() / 1000) / 60 // a Stripe aceita de 30 min a 24 h
  assert.ok(minutes > 55 && minutes < 65, String(minutes))
})

test('celular recebe a situação e esconde a troca; telas do dono dizem que não renova', async () => {
  const { deps } = world(portalCanceled)
  const data = await (await load('src/app/api/m/credits/route.ts', deps).GET()).json() as any
  assert.deepEqual(data.subscription, { endsAt: PERIOD_END, nextCharge: null, endedAt: null })
  assert.equal(data.crm_plan_key, 'semestral')
  const mobile = (d: any, native = false) => {
    let n = 0 // ordem dos useState na tela: 0 = dados, 5 = está no aplicativo
    const useState = (initial: any) => [[d, , , , , native][n++] ?? initial, () => {}]
    const Page = load('src/app/m/creditos/page.tsx', { ...deps, react: { ...React, useState, useEffect() {} }, '@/components/policy-check': { PolicyCheck: () => null } }).default
    return text(renderToStaticMarkup(React.createElement(Page)))
  }
  const canceled = mobile(data)
  assert.match(canceled, /Renovação automática cancelada/)
  assert.match(canceled, /cancelada não troca de plano/)
  assert.doesNotMatch(canceled, /Atual\b/)
  const active = mobile({ ...data, subscription: subscriptionState(renewing) })
  assert.match(active, /Trocar de plano/)
  assert.doesNotMatch(active, /cancelada/)
  for (const [over, words] of [
    [{ subscription: null }, /Não conseguimos consultar/], // a Stripe não respondeu
    [{ subscription: subscriptionState(ended) }, /Sem cobrança automática/],
    [{ subscription: null, crm_subscription_id: null }, /Sem cobrança automática/],
    [{ subscription: null, crm_subscription_id: 'apple:200' }, /Ajustes do iPhone/],
  ] as const) {
    const html = mobile({ ...data, ...over })
    assert.match(html, words)
    assert.doesNotMatch(html, /Trocar de plano|Termina em|Gerenciar ou cancelar/)
    const app = mobile({ ...data, ...over }, true)
    assert.match(app, words)
    assert.match(app, /Gerenciar assinatura no App Store/)
    assert.doesNotMatch(app, /Sua assinatura está ativa|portal/)
  }
  assert.match(mobile(data, true), /Termina em 23\/01\/2027 Renovação automática cancelada/)
  assert.match(mobile({ ...data, subscription: subscriptionState(renewing) }, true), /Ativo Sua assinatura está ativa/)

  const panel = async (subscription: any) => text(renderToStaticMarkup(await load('src/components/admin/crm-subscribers-panel.tsx', world(subscription).deps).CrmSubscribersPanel()))
  assert.match(await panel(portalCanceled), /cancelada, termina 23\/01\/2027/)
  assert.doesNotMatch(await panel(portalCanceled), /renova /)
  assert.match(await panel(renewing), /renova 23\/01\/2027/)
  assert.match(await panel(endsLater), /renova 23\/01\/2027 · termina 23\/07\/2027/)
  assert.match(await panel(ended), /encerrada em 05\/10\/2026/)
  assert.match(await page('src/app/admin/revenue/page.tsx', portalCanceled), /cancelada, termina 23\/01\/2027/)
  assert.doesNotMatch(await panel(null), /renova|termina|encerrada/)
})
