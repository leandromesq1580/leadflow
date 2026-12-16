# Admin: primeira mensagem pontual (sem inscrição)

## Pré-requisito / limites

Aplicar **083_admin_sequence_first_send.sql antes do deploy**. Nada nesta entrega aplica migration, publica ou envia. Endpoint usa a identidade própria de admin (`auth.getUser` + `buyers.is_admin`); não impersona comprador. Não alterar wrapper administrativo.

Escopo deliberadamente estreito: sequência legacy habilitada com exatamente um passo `step_order=0`, `send_template`, `delay_hours=0`, template WhatsApp autorizado, sem custom_body. Lead diretamente atribuído ao comprador ativo, sem membro delegado, não arquivado, não opt-out, sem contrato fechado. Recusa qualquer saída prévia WA/SMS, inscrição anterior desta sequência e outras inscrições active/paused. Supressões diferentes de `replied` bloqueiam inclusive quando antigas/resolvidas; não são removidas. **Somente resposta é excepcionável**, pelo timestamp exato devolvido no preview. Não muda enabled, inbound, suppressions nem cria enrollment.

## Contrato operacional (somente após revisão/autorização)

`POST /api/admin/sequences/<sequence-uuid>/first-send`

1. Preview: `{ "action":"preview", "buyer_id":"<uuid>", "lead_id":"<uuid>" }`.
   Retorna conteúdo renderizado/localizado, remetente obtido da bridge autenticada, destino, `digest` e `reply_at`. Preview não envia nem reserva; a localização pode preencher cache normal de traduções da aplicação. Não registrar corpo/telefones em logs públicos.
2. Conferir destinatário, remetente e texto. Envio explícito: mesmos buyer/lead, `action:"send"`, `operation_id` UUID novo, `confirmation:"SEND_FIRST_MESSAGE_ONLY"`, `expected_digest` copiado do preview e `acknowledged_reply_at` copiado **exatamente**, preservando microssegundos (null somente quando não há resposta).
3. `action:"status"` com mesmos buyer/lead lê recibo persistido. Sucesso só é retornado após releitura da operação confirmada.

Ledger tem unicidade `(sequence_id,lead_id)` e `operation_id`. Reserva transacional não é lease: **nunca expira nem é liberada automaticamente**. Novo UUID também não permite repetir. Trigger impede criar/atualizar enrollment para o mesmo par reservado; não bloqueia leads fora desse ledger. Há uma única chamada manual `/send`, sem fallback e sem retry. Timeout, HTTP de erro, resposta sem ID ou erro de persistência significam reconciliação, não autorização de reenviar. Não excluir reservas nem desligar trigger para tentar de novo.

`attempting` pode significar crash antes do POST, entrega sem recibo ou persistência incompleta. Exige leitura administrativa do canal/histórico para reconciliação; não há endpoint público de reset. `finish_admin_first_send` permite persistência idempotente do recibo verificado via service role, nunca novo transporte. Não confundir 503 com prova de não entrega.

## Garantias e limitações

- Ledger garante exclusão entre chamadas deste endpoint e bloqueia enrollment do mesmo par. Testes PGlite exercitam SQL real, não PostgreSQL multi-processo nem WhatsApp real.
- Não promete exactly-once externo. Outros endpoints manuais não participam do ledger. Executar sem operadores/automação concorrentes para o mesmo contato.
- Estado e remetente são revalidados imediatamente antes do POST, mas `/send` manual não oferece compare-and-send atômico com banco ou identidade da sessão: uma mudança após essa revalidação permanece janela de corrida. Não operar enquanto houver reconexão/troca de canal.
- Guard verifica `contract_closed`; não interpreta nomes de estágios comerciais. Revisão operacional deve confirmar que lead não está vendido/fora do estágio esperado antes do envio.
- Conta delegada, sequência multi-step/IA, email e qualquer opt-out não são suportados nesta operação.

## Verificação local

```sh
node --import tsx --test tests/admin-sequence-first-send.test.ts tests/admin-sequence-first-send-sql.test.ts tests/manual-bridge-message.test.ts
npx eslint 'src/app/api/admin/sequences/[id]/first-send/route.ts' tests/admin-sequence-first-send.test.ts tests/admin-sequence-first-send-sql.test.ts tests/manual-bridge-message.test.ts
npx tsc --noEmit
npm run build
```

RED observado sem migration/rota/helper e na regressão de contrato fechado. GREEN focado obtido com transporte totalmente simulado e fixture fictícia. `tsc` global encontra erros fora deste recorte (NextConfig, settings, Stripe, pipeline, locales, dependências locais ausentes e testes existentes); não declarar build/gate global aprovado. Build de produção não foi executado com segredos nem publicado.
