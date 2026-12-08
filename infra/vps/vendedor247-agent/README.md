# Agente de WhatsApp — Vendedor 24/7

Agente de IA que conversa, no WhatsApp do +1 863-280-8023, com quem pediu a demo do "Vendedor 24/7" e agenda 30 min com o Leandro.
Especificação: `Agente-WhatsApp-Vendedor247-ESPEC.md` (hermes-console-data/uploads/guru/out).

**Serviço separado do wa-bridge dos clientes** (não toca os 58 canais, nem `regiane` nem `piroli`): processo, porta (3480, só 127.0.0.1), sessão e dados próprios.

## Estado

| Peça | Estado |
|---|---|
| Filtro de entrada (antes da IA) | pronto + testado |
| Política (parar / preço / humano / irritado / jurídico / mídia) | pronta + testada |
| Travas de saída (sem preço, link, garantia, número inventado, horário não oferecido; 1ª msg diz que é IA) | prontas + testadas |
| Agenda Google (livre/ocupado + evento com Meet, ET) | código pronto, **NÃO testado contra o Google** (sem credencial) |
| Modelo de IA (OpenAI, ferramentas) | código pronto, **NÃO testado com modelo real** (sem chave) |
| Conexão WhatsApp (QR) | código pronto, **NÃO testado com o número** |
| Follow-ups (2 h, 24 h), lembretes (24 h, 1 h), "sem resposta" | prontos + testados (relógio simulado) |
| Registro + aviso ao Leandro | prontos + testados |

## Modos

- `V247_MODE=test` (padrão): lê mensagens, aplica o filtro, mas **não envia nada a ninguém**. O que enviaria vai para `data/test/outbox.jsonl`. `V247_TEST_ALLOWLIST=<números>` libera resposta real só para esses números (teste real com 2º celular).
- `V247_MODE=live`: envia de verdade. **Só com o "sim" explícito do Leandro.**
- Parada de emergência: `POST /disable` (cria `data/<modo>/DISABLED`); `POST /enable` volta.

## Filtro (spec seção 1) — ordem

1. grupo / status / lista → silêncio
2. números da própria empresa (avisos do sistema: 786-744-2126, 863-280-8696) → silêncio
3. lead disse "parar" ou já foi passado ao Leandro → silêncio
4. Leandro digitou na conversa há < 24 h → silêncio (pausa de 24 h por conversa)
5. **contato salvo, ou não deu para saber se é salvo → silêncio** (fail-closed)
6. libera se: conversa marcada com `#agente` · número no formulário < 72 h · 1ª mensagem com "Vendedor 24/7"
7. nenhum critério → silêncio

Mensagens ignoradas **não são gravadas** (só motivo + telefone mascarado `***1234`).

`#agente`: o Leandro digita `#agente` na conversa → marca (vale até para contato salvo; limpa pausa). O WhatsApp pessoal não tem etiquetas, por isso a marca é por mensagem.

## Dados

`data/<modo>/conversations/<telefone>.json` (mensagens, notas, status: `ativo | agendado | sem_resposta | passado_ao_leandro | parou`), `events.jsonl`, `outbox.jsonl`. Sem banco, sem tocar o Supabase.
`data/` está no `.gitignore` (contém conversas).

## Variáveis (arquivo de ambiente do serviço — nunca no git, nunca no chat)

`V247_MODE`, `V247_API_KEY` (obrigatória p/ API), `V247_LLM_KEY`, `V247_LLM_MODEL` (padrão `gpt-6.1-sol`),
`V247_CALENDAR=google`, `V247_GOOGLE_CLIENT_ID`, `V247_GOOGLE_CLIENT_SECRET`, `V247_GOOGLE_REFRESH_TOKEN`, `V247_GCAL_ID`,
`V247_NOTIFY_TO` (vazio = conversa "Você" do 863), `V247_TEST_ALLOWLIST`, `V247_DEMO_START_HOUR`/`END_HOUR` (padrão 10–17 ET), `V247_CHROME`.

## Agenda

Segunda a sexta, 10h–17h ET, antecedência mínima 3 h, até 7 dias, buffer de 15 min, evento de 30 min com Meet.
**Sem credencial Google o agente não oferece horário nenhum**: pergunta o melhor dia/período e passa ao Leandro (motivo `agenda_indisponivel`). Ao agendar, reconfere o horário no Google antes de criar o evento.

## Formulário (critério 72 h)

`scripts/sync-form-leads.js` (cron de 5 min) lê o Blob privado `wdt-leads` e grava `data/<modo>/form-leads.json` (nome, whatsapp, empresa, recebido). Precisa de `BLOB_READ_WRITE_TOKEN` do projeto `wdt-agencia-site`.

## Testes

```
npm test            # 39 testes (filtro, política, agenda, agente)
npm run simulate    # 12 conversas simuladas -> simulate/RESULTADO-simulacao.md
```

A simulação usa **IA em roteiro, agenda falsa e relógio fixo**: prova que filtro, travas, registro e avisos funcionam mesmo quando o modelo erra; **não prova** a qualidade do modelo real.

## Instalar no VPS (precisa de root — conta `hermes` não escreve em /opt)

Ver `deploy/wa-vendedor247.service`. Pasta `/opt/vendedor247-agent`, usuário `v247` (sem sudo), `EnvironmentFile=/etc/vendedor247/env` (modo 600).
Não use as portas 3456–3466 / 3457 (bridge). Node 20 no VPS; Chrome em `/usr/bin/google-chrome`.

## Risco

Conexão por QR **não é a API oficial**; o número pode ser bloqueado e, sendo o 863 pessoal, levaria o WhatsApp pessoal do Leandro junto. Mitigações no código: ritmo humano (digitando + atraso), limite de 12 msgs/h por conversa, máx. 2 follow-ups, nada de madrugada, filtro fail-closed. Recomendação da spec: migrar para número só de vendas depois de validar.
