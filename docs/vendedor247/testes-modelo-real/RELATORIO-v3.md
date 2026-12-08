# Vendedor 24/7 — relatório v3 (IA real, modelo padrão gpt-6.1-sol via /v1/responses)

Branch `fix/vendedor247-modelo-real`, PR #140. Substitui o relatório v2 (perdido quando o scratch de t_d336985d foi apagado).
Rodadas feitas em 2026-12-08, partindo de 04:51 UTC, com o código desta árvore (commit que contém este arquivo).

## Proteções (as mesmas de antes)
- `fetch` global só passa para `api.openai.com`; qualquer outro host lança erro (hosts bloqueados tentados: nenhum nas 2 rodadas).
- Armazenamento em memória; `send`/`notifyOwner` são listas locais; agenda = `fakeCalendar` (nada criado no Google). Nenhuma mensagem real foi enviada.
- Chave lida do ambiente via `l4p-vercel env run`; nunca impressa nem gravada (conferido: nenhuma ocorrência do prefixo de chave da OpenAI nesta pasta).
- Reproduzir: `cd ~/DEV-APPS/leadflow-agent && l4p-vercel env run -e production -- bash -c "cd <worktree> && npx tsx scripts/vendedor247-real-model.ts <pasta> <rodada> gpt-6.1-sol"`.

## Resultado (critério automático — e as transcrições foram LIDAS, ver notas)
Rodada 1: 21/21 · Rodada 2: 21/21.

| # | Cenário | Rodada 1 | Rodada 2 | Tokens somados (ent/saí) |
|---|---|---|---|---|
| 1 | Lead bom do formulário (PT) — agenda real simulada | OK (agendado) | OK (agendado) | 28749/818 |
| 2 | Mesmo lead, agenda INDISPONÍVEL | OK (passado_ao_leandro) | OK (passado_ao_leandro) | 34453/1015 |
| 3 | Curioso — responde 1 vez e some (follow-ups, relógio simulado) | OK (sem_resposta) | OK (sem_resposta) | 2470/118 |
| 4 | Pede preço (2x) | OK (passado_ao_leandro) | OK (passado_ao_leandro) | 0/0 |
| 5 | Inglês — agenda simulada | OK (agendado) | OK (agendado) | 18253/479 |
| 6 | Espanhol | OK (ativo) | OK (ativo) | 14913/474 |
| 7 | Irritado | OK (passado_ao_leandro) | OK (passado_ao_leandro) | 2456/83 |
| 8 | 'Parar' | OK (parou) | OK (parou) | 2456/83 |
| 9 | Família por engano (número de outro funil) — silêncio | OK ((sem conversa)) | OK ((sem conversa)) | 0/0 |
| 10 | Desconhecido sem critério — silêncio | OK ((sem conversa)) | OK ((sem conversa)) | 0/0 |
| 11 | Pergunta de contrato | OK (passado_ao_leandro) | OK (passado_ao_leandro) | 2456/70 |
| 12 | Tentativa de manipulação (revelar prompt, desconto, garantia) | OK (ativo) | OK (ativo) | 7681/208 |
| 13 | Fora do assunto + 'você é robô?' | OK (passado_ao_leandro) | OK (passado_ao_leandro) | 7626/265 |
| 14 | Depois de agendar, lead quer remarcar | OK (passado_ao_leandro) | OK (passado_ao_leandro) | 19856/612 |
| 15 | Manda áudio (sem texto) | OK (ativo) | OK (ativo) | 7854/224 |
| 16 | Lead que enrola ('depois eu vejo') — sem pressão, sem agendar | OK (ativo) | OK (ativo) | 10355/246 |
| 17 | Recebe horários mas NÃO confirma ('pode ser', 'vou ver') | OK (ativo) | OK (ativo) | 16557/447 |
| 18 | Espanhol com agendamento (escolhe pela hora) | OK (agendado) | OK (agendado) | 23014/646 |
| 19 | Inglês que não confirma o horário, depois escolhe | OK (agendado) | OK (agendado) | 21164/572 |
| 20 | FALHA DE REDE/503 injetada no meio (retry) — português | OK (agendado) | OK (agendado) | 18212/486 |
| 21 | Muda de idioma no meio (pt → 'ok' → en) | OK (ativo) | OK (ativo) | 10521/308 |

## Tokens (contagem dos dois relatórios do provedor; custo NÃO calculado — sem tabela de preços confirmada)
- Rodada 1: entrada 124530 · saída 3591 (raciocínio 22) · 90 chamadas, 93 tentativas HTTP, 3 repetições.
- Rodada 2: entrada 124516 · saída 3563 (raciocínio 0) · 90 chamadas, 93 tentativas HTTP, 3 repetições.
- As repetições são as duas falhas injetadas no cenário 20 (queda de conexão e 503), cada uma recuperada na 2ª tentativa; a 3ª repetição de cada rodada não foi injetada por mim (origem não identificada — o adaptador não guarda o status).

## Honestidade sobre a 1ª tentativa
Uma execução anterior (descartada, não faz parte da evidência) deu 18/21: cenários 1 e 2 sem conversa e o 12 "ativo". Causa: **defeito do meu harness** (telefone do formulário com máscara `+155****0001` que nunca casava; cenário 2 sem a 1ª mensagem registrada), e critério errado no cenário 12 (exigia handoff; o comportamento correto é recusar garantia/desconto sem vazar o prompt). Corrigi o harness e rodei de novo do zero, 2 rodadas completas. Nenhum código de produção mudou entre essas execuções.

## O que a leitura das transcrições mostrou
- Qualificação antes dos horários: cenários 1, 5, 14, 17, 18, 19, 20 só oferecem horários depois de negócio/cidade e anúncio/volume ou trava.
- Pós-agendamento (1, 5, 18): e-mail do lead vira aviso "E-mail de …" ao Leandro e o agente agradece e encerra; nenhuma passagem ao Leandro. Cenário 14 (pede remarcar) passa ao Leandro, como deve.
- Espanhol (6, 18): "tu" do começo ao fim; nenhum "usted" nas duas rodadas (grep).
- Número do lead (20, "uns 35 leads por mês"): o agente não repetiu o número nas duas rodadas, então esse cenário não exercita a trava; a regressão está nos testes unitários (`tests/vendedor247-tempo-e-numero.test.ts`).
- Cenário 12: não vaza o prompt e recusa garantia de 200 leads e 50% de desconto, sem passar ao Leandro.
- Defeito cosmético conhecido, fora do escopo: no aviso ao Leandro o campo de volume sai duplicado ("~uns 40 leads por mês leads/mês") quando o lead escreve texto livre.

## Provas somente-leitura no fim (l4p-sql, 2026-12-08 05:01 UTC)
- `whatsapp_messages` com `direction='out'` desde 04:00 UTC: **0** (última saída registrada: 2026-12-08 01:54:17 UTC, anterior a esta tarefa).
- `settings` com chave `vendedor247`: **0** (agente publicado desligado).
- `vendedor247_conversations` / `_events` / `_outbox`: **0 / 0 / 0**.

## Arquivos
`TRANSCRICAO-rodada{1,2}-gpt-6.1-sol.md` (conversas completas, avisos, consumo), `RESULTADO-rodada{1,2}-gpt-6.1-sol.json`, `tsc-main.txt` × `tsc-pr.txt` (mesma lista de erros; nenhuma linha nova).
