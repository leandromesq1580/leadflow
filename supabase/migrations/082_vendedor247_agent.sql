-- 082 — Agente de WhatsApp "Vendedor 24/7" (canal do Leandro).
--
-- Só CRIA 3 tabelas novas e 2 funções. Nenhum dado existente é lido, apagado ou reescrito.
-- Acesso somente pelo backend (service_role): RLS ligada e sem policy = nenhum outro papel lê.
--
--  * vendedor247_conversations — estado de cada conversa (JSON do agente), fila de mensagens
--    novas (pending) e trava de execução (locked_until) para um só processamento por vez.
--    Só conversas ELEGÍVEIS guardam texto; o resto nunca entra aqui.
--  * vendedor247_events — trilha de decisões (telefone só com os 4 últimos dígitos).
--  * vendedor247_outbox — o que o agente enviou ou "enviaria" (modo teste não envia a lead real).
CREATE TABLE IF NOT EXISTS public.vendedor247_conversations (
  phone            text PRIMARY KEY,
  lead_id          uuid REFERENCES public.leads(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'ativo',
  data             jsonb NOT NULL DEFAULT '{}'::jsonb,
  pending          jsonb NOT NULL DEFAULT '[]'::jsonb,
  pending_since    timestamptz,
  paused_until     timestamptz,
  locked_until     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vendedor247_conv_status_idx ON public.vendedor247_conversations (status);
CREATE INDEX IF NOT EXISTS vendedor247_conv_pending_idx ON public.vendedor247_conversations (pending_since) WHERE pending_since IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.vendedor247_events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  phone_last4 text,
  type        text NOT NULL,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS vendedor247_events_at_idx ON public.vendedor247_events (at DESC);

CREATE TABLE IF NOT EXISTS public.vendedor247_outbox (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  phone_last4 text,
  kind        text NOT NULL,              -- 'lead' | 'aviso'
  mode        text NOT NULL,              -- 'test' | 'live'
  sent        boolean NOT NULL DEFAULT false,
  tipo        text,
  chars       integer,
  text        text
);
CREATE INDEX IF NOT EXISTS vendedor247_outbox_at_idx ON public.vendedor247_outbox (at DESC);

ALTER TABLE public.vendedor247_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vendedor247_events        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vendedor247_outbox        ENABLE ROW LEVEL SECURITY;

-- Entra uma mensagem na fila da conversa, de forma atômica (duas mensagens simultâneas não se perdem).
CREATE OR REPLACE FUNCTION public.v247_push_pending(p_phone text, p_lead uuid, p_msg jsonb)
RETURNS void LANGUAGE sql SET search_path = public AS $$
  INSERT INTO vendedor247_conversations (phone, lead_id, pending, pending_since)
  VALUES (p_phone, p_lead, jsonb_build_array(p_msg), now())
  ON CONFLICT (phone) DO UPDATE
    SET pending = vendedor247_conversations.pending || jsonb_build_array(p_msg),
        pending_since = COALESCE(vendedor247_conversations.pending_since, now()),
        lead_id = COALESCE(vendedor247_conversations.lead_id, EXCLUDED.lead_id),
        updated_at = now();
$$;

-- Pega e zera a fila numa só operação (quem pega é o único que responde a essas mensagens).
CREATE OR REPLACE FUNCTION public.v247_take_pending(p_phone text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE r jsonb;
BEGIN
  SELECT pending INTO r FROM vendedor247_conversations WHERE phone = p_phone FOR UPDATE;
  UPDATE vendedor247_conversations SET pending = '[]'::jsonb, pending_since = NULL, updated_at = now() WHERE phone = p_phone;
  RETURN COALESCE(r, '[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION public.v247_push_pending(text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.v247_take_pending(text) FROM PUBLIC, anon, authenticated;
