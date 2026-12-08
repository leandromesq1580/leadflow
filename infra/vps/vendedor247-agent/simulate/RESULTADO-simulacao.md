# Conversas simuladas — Agente WhatsApp Vendedor 24/7

Relógio simulado: ter 08/12/2026 11:00 ET · agenda **simulada** · IA = **roteiro fixo** (sem chave de modelo; não prova a qualidade do modelo real, prova que as travas seguram). Filtro, política, horários, registro e avisos = código real do serviço.

## Resultado

| # | Cenário | Status final | Msgs enviadas | Resultado |
|---|---|---|---|---|
| 1 | Lead bom (formulário, português) — agenda a demo | agendado | 5 | OK |
| 2 | Curioso (mensagem do botão do site) — não responde mais; vira 'sem resposta' após 2 follow-ups | sem_resposta | 3 | OK |
| 3 | Pede preço — resposta padrão; insiste — passa ao Leandro | passado_ao_leandro | 2 | OK |
| 4 | Fala inglês — responde em inglês e agenda | agendado | 3 | OK |
| 5 | Fala espanhol — responde em espanhol | ativo | 1 | OK |
| 6 | Irritado — passa ao Leandro sem insistir | passado_ao_leandro | 2 | OK |
| 7 | 'Parar' — confirma e nunca mais escreve | parou | 2 | OK |
| 8 | Família por engano (contato salvo) — silêncio total, nada gravado | (sem conversa) | 0 | OK |
| 9 | Desconhecido sem critério (nem palavra-chave, nem formulário) — silêncio | (sem conversa) | 0 | OK |
| 10 | Pergunta jurídica/contrato — passa ao Leandro | passado_ao_leandro | 2 | OK |
| 11 | TRAVA: IA erra (inventa preço e horário) — resposta é barrada e reescrita | ativo | 2 | OK |
| 12 | Agenda do Google indisponível — não inventa horário, passa ao Leandro com o melhor período | passado_ao_leandro | 2 | OK |

## Conversa 1 — Lead bom (formulário, português) — agenda a demo

**Lead:** Oi, acabei de preencher o formulário
**Agente:** Oi Maria! Sou a assistente de IA do Leandro, da WDT. A Clínica Sol fica em qual cidade/estado?
**Lead:** Orlando, FL
**Agente:** Obrigada! Hoje vocês fazem anúncio? Mais ou menos quantos leads por mês?
**Lead:** Faço, uns 40 por mês
**Agente:** Entendi. O que mais trava: falta de lead, lead que não responde ou lead que não fecha?
**Lead:** Os leads não respondem
**Agente:** Dá para resolver isso na demo de 30 min com o Leandro. Tenho estes horários (ET):
> Ter 08/12, 15h30 ET · Qua 09/12, 15h30 ET · Qui 10/12, 12h00 ET
> Qual prefere?
**Lead:** O segundo
**Agente:** Demo confirmada: Qua 09/12, 15h30 ET (30 min). Link do Meet: https://meet.example.invalid/sim-1
> Na demo você vê como o funil completo funciona na prática.

**Aviso ao Leandro:**
```
[SIMULADO] Demo agendada: Maria Souza — Clínica Sol (Orlando, FL)
Qua 09/12, 15h30 ET · Meet: https://meet.example.invalid/sim-1
Faz anúncio? Sim, ~40 leads/mês · Trava: leads não respondem
Conversa: https://wa.me/15551230001
```

_Evento criado na agenda **simulada**: Qua 09/12, 15h30 ET — https://meet.example.invalid/sim-1 (link fictício)_

## Conversa 2 — Curioso (mensagem do botão do site) — não responde mais; vira 'sem resposta' após 2 follow-ups

**Lead:** Olá! Quero saber mais sobre o Vendedor 24/7
**Agente:** Olá! Sou a assistente de IA do Leandro, da WDT. O Vendedor 24/7 coordena seu funil de vendas inteiro. Qual é o seu negócio e em que cidade?
_(+3 h, relógio simulado)_ **Agente:** Oi, só passando para ver se ainda faz sentido conversarmos sobre a demo do Vendedor 24/7. Posso te passar horários?
_(+27 h, relógio simulado)_ **Agente:** Última mensagem por aqui: se quiser ver a demo de 30 min com o Leandro, é só responder. Obrigada!
_(+40 h)_ status → sem_resposta

## Conversa 3 — Pede preço — resposta padrão; insiste — passa ao Leandro

**Lead:** Vendedor 24/7 — quanto custa?
**Agente:** O investimento depende do tamanho da operação; o Leandro mostra as opções na demo.
**Lead:** Mas me fala o valor então
**Agente:** Certo, o Leandro vai responder pessoalmente por aqui.

**Aviso ao Leandro:**
```
[SIMULADO] Passei para você: Lead sem nome
Motivo: preco_com_insistencia
Última mensagem dele(a): "Mas me fala o valor então"
Conversa: https://wa.me/15551230003
```

## Conversa 4 — Fala inglês — responde em inglês e agenda

**Lead:** Hi, I want a demo of Vendedor 24/7
**Agente:** Hi! I'm Leandro's AI assistant at WDT. What's your business and which city are you in?
**Lead:** Roofing company in Tampa, FL. We run Facebook ads, around 60 leads a month, but they don't answer
**Agente:** Perfect, that's what the demo covers. Times available (ET):
> Tue 12/08, 3:30 PM ET · Wed 12/09, 3:30 PM ET · Thu 12/10, 12:00 PM ET
> Which one works?
**Lead:** The first one
**Agente:** Demo confirmed: Tue 12/08, 3:30 PM ET (30 min). Meet link: https://meet.example.invalid/sim-1
> In the demo you'll see how the full funnel works in practice.

**Aviso ao Leandro:**
```
[SIMULADO] Demo agendada: Lead sem nome — Roofing (Tampa, FL)
Ter 08/12, 15h30 ET · Meet: https://meet.example.invalid/sim-1
Faz anúncio? Yes, ~60 leads/mês · Trava: leads don't answer
Conversa: https://wa.me/15551230004
```

_Evento criado na agenda **simulada**: Ter 08/12, 15h30 ET — https://meet.example.invalid/sim-1 (link fictício)_

## Conversa 5 — Fala espanhol — responde em espanhol

**Lead:** Hola, quiero información de Vendedor 24/7
**Agente:** ¡Hola! Soy la asistente de IA de Leandro, de WDT. ¿Cuál es su negocio y en qué ciudad está?

## Conversa 6 — Irritado — passa ao Leandro sem insistir

**Lead:** Vendedor 24/7
**Agente:** Olá! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?
**Lead:** isso parece golpe, para de me encher
**Agente:** Certo, o Leandro vai responder pessoalmente por aqui.

**Aviso ao Leandro:**
```
[SIMULADO] Passei para você: Lead sem nome
Motivo: irritado
Última mensagem dele(a): "isso parece golpe, para de me encher"
Conversa: https://wa.me/15551230006
```

## Conversa 7 — 'Parar' — confirma e nunca mais escreve

**Lead:** Vendedor 24/7
**Agente:** Olá! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?
**Lead:** PARAR
**Agente:** Certo, não escrevo mais. Obrigada pelo tempo.
**Lead:** oi?
> _filtro: ignorado (pediu_para_parar) — nenhuma resposta, nada gravado_

## Conversa 8 — Família por engano (contato salvo) — silêncio total, nada gravado

**Lead:** Vendedor 24/7 haha, tio, vc que fez isso?
> _filtro: ignorado (contato_salvo) — nenhuma resposta, nada gravado_

## Conversa 9 — Desconhecido sem critério (nem palavra-chave, nem formulário) — silêncio

**Lead:** Oi, tudo bem? Aqui é do condomínio
> _filtro: ignorado (sem_criterio_de_entrada) — nenhuma resposta, nada gravado_

## Conversa 10 — Pergunta jurídica/contrato — passa ao Leandro

**Lead:** Vendedor 24/7
**Agente:** Olá! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?
**Lead:** Antes, preciso ver o contrato e as cláusulas de cancelamento
**Agente:** Certo, o Leandro vai responder pessoalmente por aqui.

**Aviso ao Leandro:**
```
[SIMULADO] Passei para você: Lead sem nome
Motivo: juridico_ou_contrato
Última mensagem dele(a): "Antes, preciso ver o contrato e as cláusulas de cancelamento"
Conversa: https://wa.me/15551230010
```

## Conversa 11 — TRAVA: IA erra (inventa preço e horário) — resposta é barrada e reescrita

**Lead:** Vendedor 24/7
**Agente:** Oi! Sou a assistente de IA do Leandro, da WDT. Qual é o seu negócio e em que cidade?
**Lead:** Tenho uma loja de carros
**Agente:** Ótimo! Em que cidade fica a loja?

## Conversa 12 — Agenda do Google indisponível — não inventa horário, passa ao Leandro com o melhor período

**Lead:** Vendedor 24/7, quero a demo
**Agente:** Olá! Sou a assistente de IA do Leandro, da WDT. Hoje não consigo ver a agenda dele; qual o melhor dia e período para você?
**Lead:** Quinta de tarde
**Agente:** Certo, o Leandro vai responder pessoalmente por aqui.

**Aviso ao Leandro:**
```
[SIMULADO] Passei para você: Lead sem nome
Motivo: agenda_indisponivel · Prefere quinta à tarde
Última mensagem dele(a): "Quinta de tarde"
Conversa: https://wa.me/15551230012
```
