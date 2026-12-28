import type Stripe from 'stripe'
import { formatFloridaDateTime } from './florida-time'

/**
 * SITUAÇÃO REAL DA ASSINATURA (28/12/2026). O portal da Stripe cancela gravando `cancel_at`
 * e deixa `cancel_at_period_end` em false. Quem olhava só o segundo mostrava "renovação
 * ativa" para quem já tinha cancelado. Toda tela e toda troca de plano lê daqui.
 */
export type SubscriptionState = {
  /** Quando a assinatura vai terminar, se houver cancelamento pedido. */
  endsAt: number | null
  /** Próxima cobrança prevista. Pode existir junto com endsAt: o término pode cair depois. */
  nextCharge: number | null
  /** Quando terminou, se já acabou. O id antigo fica na conta: quem ganha cortesia depois ainda o tem. */
  endedAt: number | null
}

type SubscriptionLike = Pick<Stripe.Subscription, 'status' | 'cancel_at' | 'cancel_at_period_end' | 'items'>
  & Partial<Pick<Stripe.Subscription, 'ended_at'>>

export function subscriptionState(sub: SubscriptionLike): SubscriptionState {
  // versões antigas da API traziam o período na assinatura, as atuais trazem no item
  const periodEnd = sub.items?.data?.[0]?.current_period_end
    ?? (sub as { current_period_end?: number | null }).current_period_end ?? null
  if (['canceled', 'incomplete_expired'].includes(sub.status)) return { endsAt: null, nextCharge: null, endedAt: sub.ended_at ?? sub.cancel_at ?? periodEnd ?? 0 }
  const endsAt = sub.cancel_at ?? (sub.cancel_at_period_end ? periodEnd : null)
  const renews = !!periodEnd && !sub.cancel_at_period_end && (!endsAt || endsAt > periodEnd)
  return { endsAt, nextCharge: renews && ['active', 'trialing'].includes(sub.status) ? periodEnd : null, endedAt: null }
}

/** Data da próxima renovação de uma assinatura ativa, ou null se ela não renova. */
export function nextRenewal(sub: SubscriptionLike): number | null {
  return sub.status === 'active' ? subscriptionState(sub).nextCharge : null
}

type Locale = 'pt' | 'en' | 'es'

export const subscriptionDay = (seconds: number, locale: string) =>
  formatFloridaDateTime(seconds * 1000, locale, { day: '2-digit', month: '2-digit', year: 'numeric' })

/** Assinatura feita no iPhone: não existe na Stripe, então não há troca de plano por aqui. */
export const isAppleSubscription = (subscriptionId: string | null | undefined) => !!subscriptionId?.startsWith('apple:')

/**
 * O que dizer ao cliente quando a renovação NÃO está simplesmente ativa, igual em todas as
 * telas. Retorna null só quando ela está, e é só nesse caso que se oferece troca de plano.
 * Com id e sem `state`, a Stripe não respondeu: a tela diz que não sabe, em vez de afirmar.
 */
export function renewalNotice(subscriptionId: string | null | undefined, state: SubscriptionState | null | undefined, locale: Locale): { title: string; detail: string } | null {
  const L = (pt: string, en: string, es: string) => locale === 'en' ? en : locale === 'es' ? es : pt
  if (!subscriptionId || state?.endedAt != null) return {
    title: L('Sem cobrança automática', 'No automatic billing', 'Sin cobro automático'),
    detail: L('Seu CRM Pro é cortesia / gerenciado manualmente: sem cobrança nem troca de plano por aqui.', 'Your CRM Pro is complimentary / manually managed: no billing or plan changes here.', 'Tu CRM Pro es cortesía / administrado manualmente: sin cobros ni cambios de plan por aquí.'),
  }
  if (isAppleSubscription(subscriptionId)) return {
    title: L('Assinatura feita pela App Store', 'Subscribed through the App Store', 'Suscripción hecha en la App Store'),
    detail: L('A renovação e o cancelamento ficam nos Ajustes do iPhone, em Assinaturas.', 'Renewal and cancellation are managed in iPhone Settings, under Subscriptions.', 'La renovación y la cancelación se gestionan en los Ajustes del iPhone, en Suscripciones.'),
  }
  if (!state) return {
    title: L('Não conseguimos consultar a renovação agora', 'We couldn’t check your renewal right now', 'No pudimos consultar la renovación ahora'),
    detail: L('Abra o portal da assinatura para ver a data da próxima cobrança.', 'Open the subscription portal to see your next charge date.', 'Abre el portal de la suscripción para ver la fecha del próximo cobro.'),
  }
  if (!state.endsAt) return null
  const end = subscriptionDay(state.endsAt, locale)
  if (state.nextCharge) {
    const charge = subscriptionDay(state.nextCharge, locale)
    return {
      title: L(`Cancelamento marcado para ${end}`, `Cancellation scheduled for ${end}`, `Cancelación programada para el ${end}`),
      detail: L(
        `Até lá ainda há cobrança: a próxima é em ${charge}. Se você não quer essa cobrança, fale com o suporte antes dessa data.`,
        `Charges continue until then: the next one is on ${charge}. If you don’t want that charge, contact support before that date.`,
        `Hasta entonces sigue habiendo cobros: el próximo es el ${charge}. Si no quieres ese cobro, habla con soporte antes de esa fecha.`,
      ),
    }
  }
  return {
    title: L('Renovação automática cancelada', 'Automatic renewal canceled', 'Renovación automática cancelada'),
    detail: L(
      `Não haverá nova cobrança do CRM Pro; seu acesso continua até ${end}.`,
      `There will be no new CRM Pro charge; your access continues until ${end}.`,
      `No habrá otro cobro del CRM Pro; tu acceso continúa hasta el ${end}.`,
    ),
  }
}

/**
 * Texto do botão que abre o portal da Stripe. Ele nunca some: quem assina o CRM pela Apple, ou
 * tem cortesia, pode ter complementos (apólices, IA na ligação) e faturas na Stripe.
 */
export function portalLabel(subscriptionId: string | null | undefined, state: SubscriptionState | null | undefined, locale: Locale): string {
  const L = (pt: string, en: string, es: string) => locale === 'en' ? en : locale === 'es' ? es : pt
  if (!subscriptionId || isAppleSubscription(subscriptionId) || state?.endedAt != null) return L('Faturas e cartão', 'Invoices and card', 'Facturas y tarjeta')
  return renewalNotice(subscriptionId, state, locale)
    ? L('Abrir portal da assinatura', 'Open subscription portal', 'Abrir portal de suscripción')
    : L('Gerenciar ou cancelar', 'Manage or cancel', 'Gestionar o cancelar')
}

/** Por que a troca de plano está bloqueada e o que o cliente pode fazer. */
export function planChangeBlocked(endsAt: number, locale: Locale): string {
  const end = subscriptionDay(endsAt, locale)
  return locale === 'en'
    ? `A canceled subscription can’t change plans. To keep going, reactivate it in the subscription portal or subscribe to a new plan after ${end}.`
    : locale === 'es'
      ? `Una suscripción cancelada no puede cambiar de plan. Para continuar, reactívala en el portal de la suscripción o suscríbete a un plan nuevo después del ${end}.`
      : `Assinatura cancelada não troca de plano. Para continuar, reative no portal da assinatura ou assine um novo plano depois de ${end}.`
}

/** Linha de renovação nas telas do dono (só em português). Sem `state`, a consulta falhou. */
export function adminRenewalText(state: SubscriptionState | null | undefined): string {
  if (!state) return ''
  const on = (seconds: number) => subscriptionDay(seconds, 'pt')
  if (state.endedAt) return `encerrada em ${on(state.endedAt)}`
  if (state.nextCharge) return `renova ${on(state.nextCharge)}${state.endsAt ? ` · termina ${on(state.endsAt)}` : ''}`
  return state.endsAt ? `cancelada, termina ${on(state.endsAt)}` : ''
}
