import { after } from 'next/server'
import { V247_OWNER_BUYER_ID, V247_DEBOUNCE_MS } from './config'
import { onInbound, onOwnerMessage, processPhone } from './runtime'

/**
 * Ponto único de contato do webhook do wa-bridge com o agente.
 *  - Só age no canal do Leandro (`bridgeOwner === V247_OWNER_BUYER_ID`); nos outros 57 canais
 *    retorna na 1ª linha, sem tocar em banco nem em rede.
 *  - Nunca lança e nunca muda a resposta do webhook: erro do agente é só log.
 */
export async function vendedor247Hook(
  db: any,
  e: { bridgeOwner: string | null | undefined; isOut: boolean; contactPhone: string; body: string; type?: string; name?: string },
): Promise<void> {
  if (e.bridgeOwner !== V247_OWNER_BUYER_ID) return
  if (!e.contactPhone || /@/.test(e.contactPhone)) return
  try {
    if (e.isOut) { await onOwnerMessage(db, { phone: e.contactPhone, text: e.body || '' }); return }
    const r = await onInbound(db, { phone: e.contactPhone, text: e.body || '', type: e.type, name: e.name })
    if (r.action === 'enfileirado') {
      // Espera ~6 s para juntar mensagens em sequência; o cron de 1 min cobre se esta função morrer.
      after(async () => {
        try { await new Promise(r => setTimeout(r, V247_DEBOUNCE_MS)); await processPhone(db, e.contactPhone) }
        catch (err) { console.error('[V247] processamento falhou:', (err as Error)?.message) }
      })
    }
  } catch (err) {
    console.error('[V247] hook falhou (webhook segue normal):', (err as Error)?.message)
  }
}
