import type Stripe from 'stripe'
import { formatFloridaDateTime } from './florida-time'

/**
 * SITUAÇÃO REAL DA ASSINATURA (28/12/2026). O portal da Stripe cancela gravando `cancel_at`
 * e deixa `cancel_at_period_end` em false. Quem olhava só o segundo mostrava "renovação
 * ativa" para quem já tinha cancelado. Toda tela e toda troca de plano lê daqui.
 */
export type SubscriptionState = {
  /** Quando a assinatura termina, se houver cancelamento pedido. */
  endsAt: number | null
  /** Próxima cobrança prevista. Pode existir junto com endsAt: o término pode cair depois. */
  nextCharge: number | null
}

type SubscriptionLike = Pick<Stripe.Subscription, 'status' | 'cancel_at' | 'cancel_at_period_end' | 'items'>
  & Partial<Pick<Stripe.Subscription, 'ended_at'>>

export function subscriptionState(sub: SubscriptionLike): SubscriptionState {
  // versões antigas da API traziam o período na assinatura, as atuais trazem no item
  const periodEnd = sub.items?.data?.[0]?.current_period_end
    ?? (sub as { current_period_end?: number | null }).current_period_end ?? null
  if (sub.status === 'canceled') return { endsAt: sub.ended_at ?? sub.cancel_at ?? periodEnd, nextCharge: null }
  const endsAt = sub.cancel_at ?? (sub.cancel_at_period_end ? periodEnd : null)
  const renews = !!periodEnd && !sub.cancel_at_period_end && (!endsAt || endsAt > periodEnd)
  return { endsAt, nextCharge: renews && ['active', 'trialing'].includes(sub.status) ? periodEnd : null }
}

/** Data da próxima renovação de uma assinatura ativa, ou null se ela não renova. */
export function nextRenewal(sub: SubscriptionLike): number | null {
  return sub.status === 'active' ? subscriptionState(sub).nextCharge : null
}

type Locale = 'pt' | 'en' | 'es'

export const subscriptionDay = (seconds: number, locale: string) =>
  formatFloridaDateTime(seconds * 1000, locale, { day: '2-digit', month: '2-digit', year: 'numeric' })

/**
 * O que dizer ao cliente quando a renovação NÃO está simplesmente ativa, igual em todas as
 * telas. Retorna null quando ela está. Sem `state` a Stripe não respondeu: a tela diz que não
 * sabe, em vez de afirmar que renova. Assinatura da Apple (`apple:…`) não existe na Stripe.
 */
export function renewalNotice(subscriptionId: string, state: SubscriptionState | null | undefined, locale: Locale): { title: string; detail: string } | null {
  const L = (pt: string, en: string, es: string) => locale === 'en' ? en : locale === 'es' ? es : pt
  if (subscriptionId.startsWith('apple:')) return {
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
      `Não haverá nova cobrança; seu acesso continua até ${end}.`,
      `There will be no new charge; your access continues until ${end}.`,
      `No habrá otro cobro; tu acceso continúa hasta el ${end}.`,
    ),
  }
}

/** Por que a troca de plano está bloqueada e o que o cliente pode fazer. */
export function planChangeBlocked(endsAt: number, locale: Locale): string {
  const end = subscriptionDay(endsAt, locale)
  return locale === 'en'
    ? `Your subscription is canceled and ends on ${end}, so the plan can’t be changed. To keep going, reactivate it in the subscription portal or subscribe to a new plan after that date.`
    : locale === 'es'
      ? `Tu suscripción está cancelada y termina el ${end}, por eso no se puede cambiar de plan. Para continuar, reactívala en el portal de la suscripción o suscríbete a un plan nuevo después de esa fecha.`
      : `Sua assinatura está cancelada e termina em ${end}, por isso não dá para trocar de plano. Para continuar, reative no portal da assinatura ou assine um novo plano depois dessa data.`
}
