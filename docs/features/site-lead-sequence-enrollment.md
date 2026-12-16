# Inscrição atômica dos leads do site

## Contrato

A migration `084_site_lead_sequence_enrollment.sql` substitui `site_lead_intake`
sem alterar assinatura, retorno, dedupe de telefone/idem ou permissões service-role.
Antes dela, a RPC 081 criava lead e cartão, mas não enrollment; a rota não chama
`autoEnrollByStage`. Essa função da aplicação não é uma alternativa segura para
retries, pois o caminho legacy pode reativar inscrições antigas.

A criação de lead, cartão e inscrições iniciais agora ocorre em **uma transação**:

- Somente IDs recém-criados são inscritos. Retornos por dedupe acontecem antes.
- Seleção por buyer, etapa e `enabled`; nenhuma inscrição antiga é modificada.
- `enroll_sequence` mantém o contrato de inserção/uniqueness e os locks existentes.
  O guard `ai_sequence_block` é aplicado também ao legacy, incluindo opt-out,
  resposta, arquivamento, contrato fechado e buyer inativo.
- Legacy sem steps não é inscrito. O primeiro step determina o delay inicial.
- Todas as sequências legacy elegíveis são inscritas. O índice existente permite
  apenas uma AI ativa/pausada por buyer/lead: havendo múltiplas elegíveis, a primeira
  por UUID é escolhida deterministicamente. AI soma `ai_config.initial_delay_minutes`
  antes de projetar o vencimento na janela configurada (`sequence_batch_next_window`).
- Erro inesperado no enrollment aborta também lead/cartão. Não se engole o erro:
  o retry pode repetir toda a operação, em vez de deixar um órfão deduplicado.
- Nenhuma mensagem é enviada pela RPC. Só no retorno `created=true`, a rota agenda
  `processSequencesForLead` via `after`, sem reinscrever. Isso preserva o primeiro
  envio imediato da PR143; dedupe nunca agenda processamento nem rearma inscrições.
  O engine mantém vencimento/janela e guards de resposta em claim/begin; o cron
  existente cobre falha ou interrupção do callback.
  Isso não transforma PostgreSQL + provedor externo numa transação distribuída:
  resposta que chega depois da autorização final de envio continua sendo uma
  corrida de execução preexistente, fora do escopo desta alteração.

## Implantação e limites

**Migration necessária**, com aprovação própria antes de aplicar. Não há backfill,
recuperação de leads antigos ou reativação. A rota TypeScript depende da inscrição
atômica: aplicar 084 antes de publicar essa rota, depois das migrations anteriores
(guards 071/073 e 083 admin). A 084 elimina o prefixo duplicado 083.
Rollback lógico, se autorizado: restaurar a definição de `site_lead_intake` da 081;
não remover inscrições já criadas. Alterações futuras no intake devem preservar
a mesma transação e os early returns de dedupe.

O teste usa schema mínimo sintético com funções reais das migrations. Não simula
Vercel, Supabase gerenciado, Twilio ou wa-bridge; não lê `.env` nem chama provedores.

## Verificação local

```sh
node --import tsx --test tests/site-migration-order.test.ts tests/site-atomic-dispatch.test.ts tests/site-sequence-enrollment.test.ts tests/site-lead-intake.test.ts tests/ai-sequence-cron.test.ts tests/ai-sequence-execution.test.ts tests/legacy-sequence-ownership-sql.test.ts
```

`site-sequence-fixture.cjs` compartilha o SQL com o teste PostgreSQL real:

```sh
# Python com psycopg; binários PostgreSQL 16 extraídos/instalados localmente.
# TMPDIR deve ser um diretório scratch privado, com espaço para initdb.
L4P_TEST_PG_ROOT=/caminho/raiz-pacote-postgresql python tests/site-sequence-pg-concurrency.py
L4P_TEST_PG_ROOT=/caminho/raiz-pacote-postgresql python tests/admin-first-send-pg-concurrency.py
```

O script sobe cluster descartável sem TCP, sem credenciais remotas e o encerra em
`finally`. Exercita dedupe concorrente por telefone e idem, visibilidade atômica,
resposta pós-commit e desativação concorrente. Os dados sintéticos ficam no scratch.
O harness admin carrega também a 083 e reproduz inbound real segurando lead enquanto
espera enrollment do worker. A correção limita o lock do lead ao INSERT; UPDATE de
identidade é imutável, sem adquirir lead depois de enrollment. Testa legacy e AI,
reserva admin vencendo inscrição e vice-versa, sem remover prevenção de duplicidade.

TDD: o primeiro teste de enrollment foi executado antes da migration e falhou
`0 !== 1`; após a migration passou. A cobertura inclui rollback, retries sem
reativação, filtros, delays, AI única/janela, permissões, opt-out e inbound WhatsApp/SMS
após claim bloqueando begin. O harness `.test.ts` inclui os testes SQL no `npm test`.

Na base `90a68b714f896c0928efcec6bd4c3b54e0706dc0`, a suíte ampla neste ambiente
teve 65 falhas reproduzidas em cópia `git archive` com as mesmas dependências:
mocks sem `wa-alert-pause`, `libphonenumber-js/max` ausente, regex de distribuição
antiga e timezone de recrutamento. A candidata também aciona o teste
`vendedor247-modelo-real.test.ts` que rejeita qualquer mudança fora de vendedor247/docs;
essa restrição de escopo não é um teste funcional desta correção. Não alterar esses
módulos ou esconder a falha para entregar uma migration de intake.
