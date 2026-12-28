import { NextRequest, NextResponse } from 'next/server'
import { getStripe } from '@/lib/stripe'
import { createServerSupabase } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasAcceptedCurrentPolicy } from '@/lib/policies'
import { getCrmPlan } from '@/lib/crm-plans'
import { getLocale } from '@/lib/locale'
import { checkoutPolicyMetadata, stripeTermsConsent } from '@/lib/checkout-policy'
import { stripeFraudGuards, subscriptionProduct, suspendedPurchaseBlock } from '@/lib/stripe-guards'

/**
 * POST /api/checkout/subscription — Create Stripe Checkout for CRM Pro $99/mo
 */
export async function POST(request: NextRequest) {
  try {
    // Aceita `plan` (mensal/trimestral/semestral/anual). Compat: `interval` antigo (month/year).
    const body = await request.json().catch(() => ({}))
    let planKey: string | undefined = body.plan
    if (!planKey && body.interval) planKey = body.interval === 'year' ? 'anual' : 'mensal'
    const plan = getCrmPlan(planKey || 'mensal')
    if (!plan) return NextResponse.json({ error: 'Invalid plan' }, { status: 400 })

    const supabase = await createServerSupabase()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const db = createAdminClient()
    const { data: buyer } = await db
      .from('buyers')
      .select('id, stripe_customer_id, email, name, crm_subscription_status, is_active, is_admin')
      .eq('auth_user_id', user.id)
      .single()

    if (!buyer) return NextResponse.json({ error: 'Buyer not found' }, { status: 404 })

    const suspended = await suspendedPurchaseBlock(buyer)
    if (suspended) return suspended

    // 🔏 CLICKWRAP (2026-07-28): sem aceite da política vigente, sem assinatura.
    if (!(await hasAcceptedCurrentPolicy(db, buyer.id))) {
      return NextResponse.json({
        error: 'Antes de assinar, leia e aceite a Política de Leads e Uso (caixa de aceite na página de planos).',
        policy_required: true,
      }, { status: 412 })
    }
    const policyMetadata = await checkoutPolicyMetadata(db, buyer.id, await getLocale())

    if (buyer.crm_subscription_status === 'active') {
      return NextResponse.json({ error: 'Already subscribed' }, { status: 400 })
    }

    const stripe = getStripe()

    // Create or reuse Stripe customer
    let customerId = buyer.stripe_customer_id
    if (!customerId) {
      const customer = await stripe.customers.create({ email: buyer.email, name: buyer.name, metadata: { buyer_id: buyer.id } })
      customerId = customer.id
      await db.from('buyers').update({ stripe_customer_id: customerId }).eq('id', buyer.id)
    }

    // Bônus de leads (2026-07-23) e landing page exclusiva (2026-07-24) descontinuados —
    // descrição só com o CRM em si.
    const description = `Pipeline, time, follow-ups${plan.savingsPct ? ` — economia de ${plan.savingsPct}% vs mensal` : ''}`

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{
        price_data: {
          currency: 'usd',
          ...await subscriptionProduct(stripe, { name: `Lead4Producers CRM Pro — ${plan.label}`, description }),
          unit_amount: plan.amountCents,
          recurring: { interval: plan.interval, interval_count: plan.intervalCount },
        },
        quantity: 1,
      }],
      metadata: { buyer_id: buyer.id, product_type: 'crm_pro', product_description: `CRM Pro — ${plan.label}`, plan: plan.key, interval: plan.interval, ...policyMetadata },
      subscription_data: { metadata: { buyer_id: buyer.id, plan: plan.key, interval: plan.interval, ...policyMetadata } },
      ...stripeFraudGuards,
      consent_collection: stripeTermsConsent,
      success_url: 'https://lead4producers.com/dashboard?crm=activated',
      cancel_url: 'https://lead4producers.com/dashboard/credits?cancelled=true',
    })

    return NextResponse.json({ url: session.url })
  } catch (error: any) {
    console.error('[CRM Checkout] Error:', error?.message)
    return NextResponse.json({ error: error?.message || 'Failed' }, { status: 500 })
  }
}
