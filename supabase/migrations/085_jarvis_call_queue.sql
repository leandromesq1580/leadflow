-- 085 — Fila de ligações do JARVIS após o formulário do site (/vendedor).
-- Aditiva: tabela nova + 4 funções. Não toca em leads, sequências nem em dados existentes.
-- 1 ligação por lead para sempre (PK em lead_id). Sem telefone/nome aqui: vêm de `leads` na hora da ligação.
-- Só service_role executa (RLS ligada, sem policy).
CREATE TABLE IF NOT EXISTS public.jarvis_call_queue (
  lead_id     uuid PRIMARY KEY REFERENCES public.leads(id) ON DELETE CASCADE,
  buyer_id    uuid NOT NULL REFERENCES public.buyers(id) ON DELETE CASCADE,
  status      text NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'calling', 'called', 'failed', 'uncertain')),
  due_at      timestamptz NOT NULL,
  claimed_at  timestamptz,
  finished_at timestamptz,
  call_id     text,
  outcome     text,
  response    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_jarvis_call_queue_due ON public.jarvis_call_queue (due_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_jarvis_call_queue_claimed ON public.jarvis_call_queue (claimed_at) WHERE claimed_at IS NOT NULL;
ALTER TABLE public.jarvis_call_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.jarvis_call_queue FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.jarvis_call_queue TO service_role;

-- Enfileira (1x por lead) e segura o primeiro envio da sequência de WhatsApp até `p_hold_until`.
-- Só lead do site, do comprador informado. Retorna false se já existia (nunca liga duas vezes).
CREATE OR REPLACE FUNCTION public.enqueue_jarvis_call(
  p_lead uuid, p_buyer uuid, p_due timestamptz, p_sequence uuid, p_hold_until timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n integer;
BEGIN
  PERFORM 1 FROM leads WHERE id = p_lead AND assigned_to = p_buyer AND platform = 'site';
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO jarvis_call_queue (lead_id, buyer_id, due_at) VALUES (p_lead, p_buyer, p_due)
    ON CONFLICT (lead_id) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RETURN false; END IF;
  -- Só o primeiro envio ainda não feito; nunca adianta uma data já posterior.
  UPDATE sequence_enrollments SET next_run_at = GREATEST(next_run_at, p_hold_until)
   WHERE lead_id = p_lead AND buyer_id = p_buyer AND sequence_id = p_sequence
     AND status = 'active' AND current_step = 0;
  RETURN true;
END $$;

-- Reserva a vez de ligar. Uma ligação por vez na conta inteira (o JARVIS bloqueia 60 s entre
-- ligações de qualquer destinatário): recusa se outra foi reservada nos últimos `p_gap_seconds`.
-- 'calling' esquecido há +3 min vira 'uncertain' (nunca repete: pode ter ligado).
CREATE OR REPLACE FUNCTION public.claim_jarvis_call(
  p_lead uuid, p_sequence uuid, p_gap_seconds integer DEFAULT 65, p_hold_seconds integer DEFAULT 7200
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE q jarvis_call_queue;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('jarvis-call:global', 0));
  UPDATE jarvis_call_queue SET status = 'uncertain', outcome = 'stale', finished_at = now()
   WHERE status = 'calling' AND claimed_at < now() - interval '3 minutes';
  IF EXISTS (SELECT 1 FROM jarvis_call_queue
              WHERE claimed_at > now() - make_interval(secs => p_gap_seconds)) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'spacing');
  END IF;
  UPDATE jarvis_call_queue SET status = 'calling', claimed_at = now()
   WHERE lead_id = p_lead AND status = 'pending' AND due_at <= now()
   RETURNING * INTO q;
  IF NOT FOUND THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_pending'); END IF;
  -- O WhatsApp de apoio só sai depois da ligação terminar de ser tentada.
  UPDATE sequence_enrollments SET next_run_at = GREATEST(next_run_at, now() + make_interval(secs => p_hold_seconds))
   WHERE lead_id = p_lead AND buyer_id = q.buyer_id AND sequence_id = p_sequence
     AND status = 'active' AND current_step = 0;
  RETURN jsonb_build_object('claimed', true);
END $$;

-- Fora da janela de horário: devolve para a fila com novo horário e segura o WhatsApp junto.
CREATE OR REPLACE FUNCTION public.defer_jarvis_call(
  p_lead uuid, p_sequence uuid, p_due timestamptz, p_hold_until timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE q jarvis_call_queue;
BEGIN
  UPDATE jarvis_call_queue SET due_at = p_due WHERE lead_id = p_lead AND status = 'pending' RETURNING * INTO q;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE sequence_enrollments SET next_run_at = GREATEST(next_run_at, p_hold_until)
   WHERE lead_id = p_lead AND buyer_id = q.buyer_id AND sequence_id = p_sequence
     AND status = 'active' AND current_step = 0;
  RETURN true;
END $$;

-- Fecha a tentativa. `p_followup_seconds`: NULL = não mexe no WhatsApp (resultado incerto);
-- 0 = ligação não saiu, WhatsApp agora; 7200 = ligou, WhatsApp em 2 h. Só o 1º envio ainda não feito.
CREATE OR REPLACE FUNCTION public.finish_jarvis_call(
  p_lead uuid, p_sequence uuid, p_status text, p_outcome text, p_call_id text, p_response jsonb, p_followup_seconds integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE q jarvis_call_queue;
BEGIN
  IF p_status NOT IN ('called', 'failed', 'uncertain') THEN
    RAISE EXCEPTION 'invalid_status' USING ERRCODE = '22023';
  END IF;
  UPDATE jarvis_call_queue SET status = p_status, outcome = p_outcome, call_id = p_call_id,
         response = p_response, finished_at = now()
   WHERE lead_id = p_lead AND status IN ('calling', 'uncertain') RETURNING * INTO q;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_followup_seconds IS NOT NULL THEN
    UPDATE sequence_enrollments SET next_run_at = now() + make_interval(secs => p_followup_seconds)
     WHERE lead_id = p_lead AND buyer_id = q.buyer_id AND sequence_id = p_sequence
       AND status = 'active' AND current_step = 0;
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.enqueue_jarvis_call(uuid, uuid, timestamptz, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_jarvis_call(uuid, uuid, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.defer_jarvis_call(uuid, uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_jarvis_call(uuid, uuid, text, text, text, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_jarvis_call(uuid, uuid, timestamptz, uuid, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_jarvis_call(uuid, uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.defer_jarvis_call(uuid, uuid, timestamptz, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_jarvis_call(uuid, uuid, text, text, text, jsonb, integer) TO service_role;
