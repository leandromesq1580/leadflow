import type Stripe from 'stripe'
import { NextResponse } from 'next/server'
import type { Locale } from './i18n'
import { getLocale } from './locale'

/**
 * TRAVAS DE COBRANÇA (28/12/2026). Origem: duas disputas "fraudulent" perdidas (US$ 198)
 * com política aceita. Aceite de termos não responde a "não fui eu"; autenticação do
 * cartão pelo banco (3DS) responde. Todo Checkout pago passa por aqui.
 */

/** Texto que o cliente lê na fatura do cartão. A conta Stripe é "WDT AI AGENCY" e é
 *  compartilhada com outros negócios, então o nome vai por cobrança/produto, não na conta.
 *  14 letras: com o prefixo da conta ("WDTLLC* ") fecha exatamente o limite de 22. */
export const CARD_STATEMENT_NAME = 'LEAD4PRODUCERS'

/** Só cartão, com 3DS pedido em toda compra, e sem Link (39 das 48 vendas saíam por ele,
 *  nenhuma autenticada). Apple Pay e Google Pay continuam: entram como cartão. */
export const stripeFraudGuards = {
  payment_method_types: ['card' as const],
  payment_method_options: { card: { request_three_d_secure: 'any' as const } },
  wallet_options: { link: { display: 'never' as const } },
}

type ProductInput = { name: string; description?: string }

/**
 * Produto da assinatura com o nome da fatura. Em assinatura a Stripe lê o texto do
 * PRODUTO, e o Checkout não aceita esse campo dentro de product_data. Se a criação
 * falhar, vende com o produto embutido: perder o nome é melhor que perder a venda.
 */
export async function subscriptionProduct(
  stripe: Pick<Stripe, 'products'>, input: ProductInput,
): Promise<{ product: string } | { product_data: ProductInput }> {
  try {
    const product = await stripe.products.create({ ...input, statement_descriptor: CARD_STATEMENT_NAME })
    return { product: product.id }
  } catch (error) {
    console.error('[Checkout] produto com nome na fatura falhou:', error instanceof Error ? error.message : error)
    return { product_data: input }
  }
}

/** Conta bloqueada não compra. A tela já some no layout; isto fecha a chamada direta à API. */
export async function suspendedPurchaseBlock(
  buyer: { is_active?: boolean | null; is_admin?: boolean | null }, readLocale: () => Promise<Locale> = getLocale,
) {
  if (buyer.is_active !== false || buyer.is_admin === true) return null
  const locale = await readLocale()
  const error = locale === 'en' ? 'Account suspended. Talk to our team to buy again.'
    : locale === 'es' ? 'Cuenta suspendida. Habla con nuestro equipo para volver a comprar.'
      : 'Conta suspensa. Fale com a nossa equipe para voltar a comprar.'
  return NextResponse.json({ error, code: 'ACCOUNT_SUSPENDED' }, { status: 403 })
}
