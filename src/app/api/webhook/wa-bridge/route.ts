import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { shouldIgnoreWhatsAppEvent, whatsAppMediaType } from '@/lib/wa-message-content'
import { localeDoBuyer, trad } from '@/lib/buyer-locale'
import { sameWhatsAppPhone, whatsAppPhoneVariants, whatsAppStoredPhoneVariants, selectWhatsAppConversation, whatsappEventCutoff, type WhatsAppOutboundContext } from '@/lib/wa-conversation-routing'
import { vendedor247Hook } from '@/lib/vendedor247/hook'

// O agente responde em segundo plano (debounce + IA): precisa de mais que o padrão da Vercel.
export const maxDuration = 120

/**
 * POST /api/webhook/wa-bridge
 * Receives inbound WhatsApp messages from wa-bridge on VPS.
 *
 * Routing rules (HIERARQUIA — leia antes de mexer):
 *
 *   1. Acha leads pelo phone do remetente (FROM).
 *   2. Pra cada lead candidato, resolve o "owner REAL":
 *        - Se lead.assigned_to_member -> buyer da conta do team_member
 *        - Senao -> lead.assigned_to
 *      Owner do member SEMPRE ganha de owner da agency. Sempre.
 *   3. Restringe ao dono da bridge / seus leads delegados ANTES de desempatar.
 *      Em duplicidade, prefere a conversa de saída mais recente do número
 *      recebido, validada contra a bridge do owner REAL. Depois: afinidade da
 *      bridge, recipient inequívoco, delegação e recência. Bridge compartilhada
 *      NÃO pode escolher um recipient arbitrário com limit(1).
 *   4. Inbox final = owner REAL do lead escolhido. recipientBuyerId
 *      NUNCA sobrescreve. Erro historico (commit 482464a) era inverter
 *      isso e fazer leads delegados pra team_member caírem na agency.
 */
export async function POST(request: NextRequest) {
  try {
    const apikey = request.headers.get('apikey')
    const expected = (process.env.WA_BRIDGE_KEY || 'leadflow-bridge-2026').trim()
    if (apikey !== expected) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { wa_message_id, from, to, body, type, has_media, media_url, media_type, direction, push_name, bridge_owner_buyer_id, timestamp } = await request.json()
    if (!wa_message_id || !from) {
      return NextResponse.json({ error: 'Missing fields' }, { status: 400 })
    }
    // Reject transport-only events before dedupe, persistence or notifications.
    if (shouldIgnoreWhatsAppEvent({ wa_message_id, body, type, has_media, media_url, media_type, direction })) {
      return NextResponse.json({ skipped: 'non_message' })
    }
    const storedMediaType = whatsAppMediaType({ media_type, type, has_media })
    // direction='out' = mensagem que o DONO enviou (do celular ou via backfill).
    // Inbound (default): o LEAD é quem mandou (from); bridge = to.
    // Outbound: o LEAD é o destinatário (to); bridge = from.
    const isOut = direction === 'out'

    const db = createAdminClient()

    // Dedupe — com uma exceção: mensagem que já existe SEM o arquivo.
    //
    // A mídia se perde quando o download no navegador da bridge falha (o servidor
    // ficou sem memória e o renderer morre no meio, sem lançar erro). A linha fica
    // com media_type preenchido e media_url NULL — é a caixa vermelha "não foi salvo".
    // Antes, uma segunda tentativa (backfill) era descartada aqui e o furo virava
    // permanente. Agora, se a repetição TROUXE o arquivo e a linha guardada não tem,
    // a gente preenche. Só isso: nada de duplicar mensagem nem sobrescrever texto.
    const { data: existing, error: existingError } = await db
      .from('whatsapp_messages')
      .select('id, media_url')
      .eq('wa_message_id', wa_message_id)
      .maybeSingle()
    if (existingError) throw existingError
    if (existing) {
      if (media_url && !existing.media_url) {
        await db.from('whatsapp_messages')
          .update({ media_url, ...(media_type ? { media_type } : {}) })
          .eq('id', existing.id)
        return NextResponse.json({ healed: 'media' })
      }
      return NextResponse.json({ skipped: 'duplicate' })
    }

    const normalizedFrom = String(from).replace(/\D/g, '')
    const normalizedTo = String(to || '').replace(/\D/g, '')
    // O LEAD (contato) vs o nº do bridge do dono — dependem da direção.
    const contactPhone = isOut ? normalizedTo : normalizedFrom
    const ownBridgePhone = isOut ? normalizedFrom : normalizedTo

    // Resolve recipient buyer (so usado pra desempate em lead duplicado) — pelo nº do bridge do dono
    let recipientBuyerId: string | null = null
    if (ownBridgePhone) {
      // Admin/legacy writers accept formatted phone text. An IN of textual
      // aliases can hide another canonical owner and falsely grant access.
      // Scan minimal fields once, in stable primary-key order; normalize only
      // in memory. Keyset pagination continues through an EMPTY page, not a
      // short one (PostgREST may cap responses below our requested page size).
      const recipientIds = new Set<string>()
      let afterId: string | null = null
      while (true) {
        let query = db.from('buyers').select('id, wa_bridge_phone')
          .order('id', { ascending: true }).limit(250)
        if (afterId) query = query.gt('id', afterId)
        const { data: bridgeBuyers, error: bridgeError } = await query
        if (bridgeError) throw bridgeError
        if (!bridgeBuyers?.length) break
        for (const buyer of bridgeBuyers) {
          if (sameWhatsAppPhone(buyer.wa_bridge_phone, ownBridgePhone)) recipientIds.add(buyer.id)
        }
        afterId = bridgeBuyers[bridgeBuyers.length - 1].id
      }
      // Do not infer an owner or use partial results until EVERY page succeeds.
      recipientBuyerId = recipientIds.size === 1 ? [...recipientIds][0] : null
    }

    if (!contactPhone) return NextResponse.json({ skipped: 'no_contact' })

    // 🔒 ÂNCORA DE SEGURANÇA: DONO da bridge que capturou a mensagem (a bridge manda no
    // payload). Uma conversa SÓ pode ser atribuída a um lead DESTE dono — nunca cruza contas.
    // Sem dono identificado, descarta (melhor perder 1 msg do que vazar conversa de terceiro).
    const bridgeOwner = (typeof bridge_owner_buyer_id === 'string' && bridge_owner_buyer_id.trim())
      ? bridge_owner_buyer_id.trim()
      : recipientBuyerId
    if (!bridgeOwner) {
      console.log('[WA Inbox] sem dono de bridge identificado — descartado (anti-vazamento)')
      return NextResponse.json({ skipped: 'no_bridge_owner' })
    }

    // Agente Vendedor 24/7 — SÓ no canal do Leandro (863). Nos demais canais retorna na 1ª linha.
    // Nunca altera a resposta abaixo: o fluxo normal do CRM continua idêntico.
    await vendedor247Hook(db, { bridgeOwner, isOut, contactPhone, rawContact: String((isOut ? to : from) ?? ''), body: body || '', type, name: push_name })

    // Conta de VENDAS (prospect chegando pela página de vendas). Usada abaixo.
    const NEW_CLIENT_BUYER = '2b1971f5-cfa4-4256-bd9e-44c14cd61ffc'

    // "Atendimento a clientes" só vale na bridge da EMPRESA (vendas ou admin). Numa bridge de
    // cliente comum, papo com outro comprador NÃO vira atendimento — seria vazar conversa privada.
    let bridgeOwnerIsCompany = bridgeOwner === NEW_CLIENT_BUYER
    if (!bridgeOwnerIsCompany) {
      const { data: bo } = await db.from('buyers').select('is_admin').eq('id', bridgeOwner).maybeSingle()
      bridgeOwnerIsCompany = !!bo?.is_admin
    }

    // 👥 É um CLIENTE (comprador cadastrado)? Atendimento a clientes é um canal
    // SEPARADO do de leads (mesmo número, mas caixas distintas; só admins veem).
    // Tem prioridade: se o contato é um buyer, a conversa é de cliente, não lead.
    // IMPORTANTE: buyers.phone vem FORMATADO ('+1(442)234-4782'), então comparamos
    // os DÍGITOS normalizados (últimos 10) — ilike com dígitos puros não casaria.
    const cph10 = contactPhone.slice(-10)
    const { data: activeBuyers } = await db.from('buyers').select('id, name, phone, whatsapp').eq('is_active', true)
    const clientBuyer = (activeBuyers || []).find(b => {
      const p1 = String(b.phone || '').replace(/\D/g, '').slice(-10)
      const p2 = String(b.whatsapp || '').replace(/\D/g, '').slice(-10)
      return cph10.length === 10 && (p1 === cph10 || p2 === cph10)
    })
    if (clientBuyer && bridgeOwnerIsCompany) {
      const { data: dupC } = await db.from('client_messages').select('id').eq('wa_message_id', wa_message_id).maybeSingle()
      if (dupC) return NextResponse.json({ skipped: 'duplicate_client' })
      await db.from('client_messages').insert({
        client_buyer_id: clientBuyer.id,
        direction: isOut ? 'out' : 'in',
        from_phone: normalizedFrom,
        to_phone: to || '',
        body: body || '',
        media_type: storedMediaType,
        media_url: media_url || null,
        wa_message_id,
        status: isOut ? 'sent' : 'received',
      })
      // Mensagem de cliente NÃO gera aviso no grupo (evita spam) — só entra na
      // caixa de Atendimento a Clientes, onde o admin vê e responde.
      return NextResponse.json({ success: true, client_buyer_id: clientBuyer.id })
    }

    // Match exact country-aware aliases BEFORE LIMIT; suffixes can cross countries
    // or miss Brazil's ninth digit. phone_digits already strips stored formatting.
    const contactPhones = whatsAppPhoneVariants(contactPhone)
    const { data: candidates, error: candidatesError } = await db
      .from('leads')
      .select('id, assigned_to, assigned_to_member, phone, name, created_at, assigned_at')
      .in('phone_digits', contactPhones)
      .is('redelivered_to_lead_id', null) // Nova entrega encerra o cadastro anterior, sem copiar sua conversa.
      .order('created_at', { ascending: false })
      .limit(100)
    if (candidatesError) throw candidatesError

    if (!candidates || candidates.length === 0) {
      // 🆕 NOVO CLIENTE: caiu na bridge de VENDAS (18632808696 = Lead4Pro /
      // regiane@myhomefirst.us). Não é lead de seguro — é um prospect chegando pela
      // página de vendas. Cria um lead na pipeline do Lead4Pro pra Regiane atender.
      // NÃO conta nas métricas (dashboard filtra esse buyer) e NÃO avisa o grupo;
      // já nasce com notified_at (fora da reconciliação/spam). Só na 1ª mensagem —
      // as próximas casam esse lead e caem no fluxo normal de inbox.
      if (!isOut && bridgeOwner === NEW_CLIENT_BUYER) {
        const nowIso = new Date().toISOString()
        // Dedup anti-corrida: 2 msgs do MESMO numero novo chegando juntas criavam 2
        // leads "Novo cliente". Re-checa o telefone exato AGORA (a checagem de
        // candidates roda antes; o lead irmao pode ter sido criado no meio). Se ja
        // existe lead na conta de vendas com esse telefone, anexa a msg e sai.
        const { data: dupeLead } = await db.from('leads')
          .select('id').eq('assigned_to', NEW_CLIENT_BUYER).in('phone_digits', contactPhones)
          .order('created_at', { ascending: true }).limit(1).maybeSingle()
        if (dupeLead) {
          await db.from('whatsapp_messages').insert({
            buyer_id: NEW_CLIENT_BUYER, lead_id: dupeLead.id, direction: 'in',
            from_phone: normalizedFrom, to_phone: to || '', body: body || '',
            media_type: storedMediaType,
            media_url: media_url || null, wa_message_id, status: 'delivered',
          })
          return NextResponse.json({ success: true, existing_client_lead: dupeLead.id })
        }
        // Nome real do WhatsApp (pushname) quando vier; senão "Novo cliente XXXX".
        const waName = typeof push_name === 'string' ? push_name.trim() : ''
        const leadName = (waName.length >= 2 && waName.length <= 60 && /[a-zA-ZÀ-ÿ]/.test(waName)) ? waName : `Novo cliente ${contactPhone.slice(-4)}`
        const { data: newLead } = await db.from('leads').insert({
          name: leadName,
          phone: contactPhone, email: '', city: '', state: '',
          interest: 'Quer comprar leads', campaign_name: 'NOVO CLIENTE (vendas)',
          type: 'hot', status: 'assigned', product_type: 'lead',
          assigned_to: NEW_CLIENT_BUYER, assigned_at: nowIso, notified_at: nowIso,
        }).select('id').single()
        if (newLead) {
          const { data: pipe } = await db.from('pipelines')
            .select('id, stages:pipeline_stages(id, position)')
            .eq('buyer_id', NEW_CLIENT_BUYER).eq('is_default', true).maybeSingle()
          if (pipe?.stages?.length) {
            const firstStage = (pipe.stages as any[]).sort((a, b) => a.position - b.position)[0]
            await db.from('pipeline_leads').upsert({
              lead_id: newLead.id, pipeline_id: pipe.id, stage_id: firstStage.id, position: 0, moved_at: nowIso,
            }, { onConflict: 'lead_id,pipeline_id' })
          }
          await db.from('whatsapp_messages').insert({
            buyer_id: NEW_CLIENT_BUYER, lead_id: newLead.id, direction: 'in',
            from_phone: normalizedFrom, to_phone: to || '', body: body || '',
            media_type: storedMediaType,
            media_url: media_url || null, wa_message_id, status: 'delivered',
          })
          console.log(`[WA Inbox] NOVO CLIENTE → Lead4Pro: lead ${newLead.id} (${contactPhone})`)
          return NextResponse.json({ success: true, new_client_lead: newLead.id })
        }
      }
      console.log(`[WA Inbox] No matching lead for phone ${contactPhone} (dir=${direction || 'in'})`)
      return NextResponse.json({ skipped: 'no_lead' })
    }

    // Pra cada candidato, resolve o owner REAL (member buyer > agency).
    // Coleta team_members em batch pra economizar queries.
    const memberIds = Array.from(new Set(candidates.map(c => c.assigned_to_member).filter(Boolean) as string[]))
    const memberBuyerById = new Map<string, string>()
    if (memberIds.length > 0) {
      const { data: members, error: membersError } = await db
        .from('team_members')
        .select('id, auth_user_id')
        .in('id', memberIds)
      if (membersError) throw membersError
      const authIds = (members || []).map(m => m.auth_user_id).filter(Boolean) as string[]
      if (authIds.length > 0) {
        const { data: buyers, error: buyersError } = await db
          .from('buyers')
          .select('id, auth_user_id')
          .in('auth_user_id', authIds)
        if (buyersError) throw buyersError
        const authToBuyer = new Map<string, string>()
        for (const b of buyers || []) {
          if (b.auth_user_id) authToBuyer.set(b.auth_user_id, b.id)
        }
        for (const m of members || []) {
          if (m.auth_user_id) {
            const bid = authToBuyer.get(m.auth_user_id)
            if (bid) memberBuyerById.set(m.id, bid)
          }
        }
      }
    }

    const enriched = candidates.map(c => {
      const memberBuyerId = c.assigned_to_member ? memberBuyerById.get(c.assigned_to_member) || null : null
      const ownerBuyerId = memberBuyerId || c.assigned_to || null
      return { ...c, memberBuyerId, ownerBuyerId }
    })

    // 🔒 ESCOPO: só aceita lead que pertence ao DONO DA BRIDGE (dele direto OU delegado a um
    // membro DELE). Se o contato não é lead dele, é conversa pessoal / de outra conta → NÃO
    // grava. Era EXATAMENTE aqui que a conversa de um cliente caía na caixa de outro.
    const owned = enriched.filter(c => c.assigned_to === bridgeOwner || c.memberBuyerId === bridgeOwner)
    if (owned.length === 0) {
      console.log(`[WA Inbox] contato ${contactPhone} nao e lead do dono da bridge ${bridgeOwner} — descartado`)
      return NextResponse.json({ skipped: 'not_owner_lead' })
    }
    const ownerBridgePhones = new Map<string, string | null>()
    const cutoff = whatsappEventCutoff(timestamp)
    const outbound: WhatsAppOutboundContext[] = []
    if (owned.length > 1) {
      const ownerIds = [...new Set(owned.map(c => c.ownerBuyerId).filter(Boolean))] as string[]
      const { data: ownerBridges, error: ownerBridgesError } = await db.from('buyers')
        .select('id, wa_bridge_phone').in('id', ownerIds)
      if (ownerBridgesError) throw ownerBridgesError
      for (const owner of ownerBridges || []) ownerBridgePhones.set(owner.id, owner.wa_bridge_phone)
      const context = await Promise.all(owned.filter(c => c.ownerBuyerId &&
        sameWhatsAppPhone(ownerBridgePhones.get(c.ownerBuyerId), ownBridgePhone),
      ).map(async c => {
        const { data, error } = await db.from('whatsapp_messages')
          .select('lead_id, buyer_id, from_phone, sent_at')
          .eq('lead_id', c.id).eq('buyer_id', c.ownerBuyerId!)
          .eq('direction', 'out').in('status', ['sent', 'delivered', 'read'])
          .or([...whatsAppStoredPhoneVariants(ownBridgePhone).map(phone => `from_phone.eq.${phone}`), 'from_phone.eq.', 'from_phone.is.null'].join(','))
          .lte('sent_at', cutoff).order('sent_at', { ascending: false }).limit(1)
        if (error) throw error
        return data || []
      }))
      outbound.push(...context.flat())
    }
    const match = selectWhatsAppConversation({
      candidates: owned, bridgeOwner, bridgePhone: ownBridgePhone, recipientBuyerId,
      ownerBridgePhones, outbound, cutoff,
    })

    if (!match?.ownerBuyerId) {
      console.log('[WA Inbox] Lead sem owner valido — skip')
      return NextResponse.json({ skipped: 'no_owner' })
    }

    // Inbox = owner REAL do lead. NUNCA recipientBuyerId.
    const inboxBuyerId = match.ownerBuyerId
    const notifyBuyerId = match.ownerBuyerId

    // 🔁 DEDUP DE SAÍDA: o app (/api/whatsapp/messages) já grava a mensagem que ELE
    // enviou. Em contato @lid/grupo a bridge não devolve ack → a linha do app fica com
    // wa_message_id NULL. Quando o message_create chega aqui (id real), em vez de inserir
    // uma 2ª linha (DUPLICATA no inbox), ATUALIZA a linha do app. Casa por lead+texto
    // (imune ao formato @lid/@c.us). Só saída.
    if (isOut && wa_message_id) {
      const findTwin = async () => {
        const { data } = await db
          .from('whatsapp_messages')
          .select('id')
          .eq('lead_id', match.id)
          .eq('direction', 'out')
          .is('wa_message_id', null)
          .eq('body', body || '')
          .gte('sent_at', new Date(Date.now() - 5 * 60 * 1000).toISOString())
          .order('sent_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        return data
      }
      // RE-CHECAGEM (fecha a CORRIDA): se o message_create chega ANTES do app commitar
      // a linha NULL, a 1ª busca não acha e sobrava duplicata. Espera 2s e tenta de novo
      // — o insert do app aterrissa nesse meio-tempo. Só depois disso é que insere.
      let pending = await findTwin()
      if (!pending) { await new Promise(r => setTimeout(r, 2000)); pending = await findTwin() }
      if (pending) {
        await db.from('whatsapp_messages').update({ wa_message_id, status: 'sent' }).eq('id', pending.id)
        return NextResponse.json({ merged: pending.id })
      }
    }

    const { error: insertError } = await db.from('whatsapp_messages').insert({
      buyer_id: inboxBuyerId,
      lead_id: match.id,
      direction: isOut ? 'out' : 'in',
      from_phone: normalizedFrom,
      to_phone: to || '',
      body: body || '',
      media_type: storedMediaType,
      media_url: media_url || null,
      wa_message_id,
      status: isOut ? 'sent' : 'delivered',
    })
    if (insertError) {
      // Concurrent retries of the same WhatsApp id are safe; other persistence
      // errors must not be acknowledged as a successful delivery to the CRM.
      if (insertError.code === '23505') return NextResponse.json({ skipped: 'duplicate' })
      throw insertError
    }

    // Auto-corrige o nome: lead criado como "Novo cliente XXXX" (1a msg sem pushname,
    // ex. e2e_notification) ganha o NOME REAL do WhatsApp quando o lead manda um chat
    // com pushname. Só inbound (o pushname e de quem MANDOU = o lead) e só sobrescreve
    // o nome generico — nunca um nome ja editado a mao (ex. "Toddy").
    const leadUpdates: Record<string, any> = { updated_at: new Date().toISOString() }
    if (!isOut) {
      const waName = typeof push_name === 'string' ? push_name.trim() : ''
      if (waName.length >= 2 && waName.length <= 60 && /[a-zA-ZÀ-ÿ]/.test(waName) && /^Novo cliente \d+$/.test(match.name || '')) {
        leadUpdates.name = waName
        console.log(`[WA Inbox] auto-rename: "${match.name}" -> "${waName}" (lead ${match.id})`)
      }
    }
    await db.from('leads').update(leadUpdates).eq('id', match.id)

    // Push só pra mensagem RECEBIDA (não pra mensagem que o próprio dono mandou)
    if (!isOut) try {
      const { pushToBuyer } = await import('@/lib/push-notify')
      // Idioma do corretor (settings, via buyer-locale) — webhook não enxerga cookie; falha vira 'pt'
      const T = trad(await localeDoBuyer(db, notifyBuyerId))
      const preview = body
        ? String(body).slice(0, 80)
        : media_type === 'audio' ? T('🎤 Mensagem de voz', '🎤 Voice message', '🎤 Mensaje de voz')
        : media_type === 'image' ? T('📷 Enviou uma imagem', '📷 Sent an image', '📷 Envió una imagen')
        : media_type === 'video' ? T('🎥 Enviou um vídeo', '🎥 Sent a video', '🎥 Envió un video')
        : media_type ? T('📎 Enviou um arquivo', '📎 Sent a file', '📎 Envió un archivo') : T('Nova mensagem', 'New message', 'Nuevo mensaje')
      pushToBuyer(notifyBuyerId, {
        title: `💬 ${match.name || 'Lead'}`,
        body: preview,
        url: `/dashboard/whatsapp?lead=${match.id}`,
        tag: `msg-${match.id}`,
      }).catch(err => console.error('[Push msg] err', err))
    } catch {}

    return NextResponse.json({ success: true, lead_id: match.id, buyer_id: inboxBuyerId })
  } catch (err: any) {
    console.error('[WA Webhook] Error:', err?.message || err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
