-- 081 — Entrada de leads do site wdtagencia.digital/vendedor direto no CRM do dono.
--
-- Só cria uma função. Nenhum dado existente é lido, apagado ou reescrito.
-- Chamada somente pelo backend (service_role) pela rota /api/webhook/site-lead.
--
-- Invariantes (o motivo de ser uma função e não duas gravações soltas):
--  * lead + cartão no funil nascem na MESMA transação (nunca lead órfão sem cartão);
--  * idempotência (idem) e dedupe por telefone/30 dias sob trava de aconselhamento:
--    duas requisições simultâneas do mesmo contato devolvem o mesmo lead;
--  * NÃO define assigned_at (o trigger de recibo de entrega só dispara com ele),
--    NÃO define meta_lead_id (fora da reconciliação de avisos e dos relatórios do
--    marketplace), NÃO toca em credits e NÃO dispara aviso, sequência ou automação.
CREATE OR REPLACE FUNCTION public.site_lead_intake(
  p_buyer uuid, p_pipeline uuid, p_stage uuid,
  p_name text, p_phone text, p_form text, p_raw jsonb, p_idem text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  digits text := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');
  existing uuid;
  new_id uuid;
BEGIN
  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'invalid_name' USING ERRCODE = '22023';
  END IF;
  IF length(digits) NOT BETWEEN 8 AND 15 THEN
    RAISE EXCEPTION 'invalid_phone' USING ERRCODE = '22023';
  END IF;
  IF p_idem IS NOT NULL AND btrim(p_idem) = '' THEN p_idem := NULL; END IF;

  -- O destino tem de ser do próprio comprador: estágio ∈ funil ∈ comprador.
  PERFORM 1 FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
   WHERE s.id = p_stage AND s.pipeline_id = p_pipeline AND p.buyer_id = p_buyer;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_target' USING ERRCODE = 'P0002'; END IF;

  -- Ordem fixa das travas (telefone, depois idem) para não haver deadlock.
  PERFORM pg_advisory_xact_lock(hashtextextended('site-intake:phone:' || p_buyer || ':' || digits, 0));
  IF p_idem IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('site-intake:idem:' || p_buyer || ':' || p_idem, 0));
    SELECT id INTO existing FROM leads
     WHERE assigned_to = p_buyer AND platform = 'site' AND form_name = p_form
       AND raw_data->>'intake_idem' = p_idem
     ORDER BY created_at LIMIT 1;
    IF existing IS NOT NULL THEN
      RETURN jsonb_build_object('lead_id', existing, 'created', false, 'reason', 'idem');
    END IF;
  END IF;

  -- Mesmo contato (phone_digits), mesmo comprador, últimos 30 dias, só entradas do
  -- site e não arquivadas: não cria segundo cartão.
  SELECT id INTO existing FROM leads
   WHERE assigned_to = p_buyer AND platform = 'site' AND archived IS NOT TRUE
     AND phone_digits = digits AND created_at >= now() - interval '30 days'
   ORDER BY created_at DESC LIMIT 1;
  IF existing IS NOT NULL THEN
    RETURN jsonb_build_object('lead_id', existing, 'created', false, 'reason', 'phone_30d');
  END IF;

  INSERT INTO leads (name, phone, email, state, city, interest, campaign_name, form_name,
                     platform, raw_data, type, status, product_type, lead_language, assigned_to)
  VALUES (btrim(p_name), '+' || digits, '', '', '', 'Prospect do site WDT (vendedor)', 'Site WDT', p_form,
          'site', coalesce(p_raw, '{}'::jsonb) || jsonb_build_object('intake_idem', p_idem),
          'hot', 'assigned', 'lead', 'pt', p_buyer)
  RETURNING id INTO new_id;

  INSERT INTO pipeline_leads (lead_id, pipeline_id, stage_id, position, moved_at)
  VALUES (new_id, p_pipeline, p_stage, 0, now());

  RETURN jsonb_build_object('lead_id', new_id, 'created', true, 'reason', 'created');
END $$;

REVOKE ALL ON FUNCTION public.site_lead_intake(uuid, uuid, uuid, text, text, text, jsonb, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.site_lead_intake(uuid, uuid, uuid, text, text, text, jsonb, text) TO service_role;
