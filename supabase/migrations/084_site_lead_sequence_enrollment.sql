-- 084 — Site intake: lead + card + initial enrollment commit together.
-- No backfill, reactivation, outbound send, credit or delivery notification.
-- Replaces 081 preserving its signature, dedupe and return contract.
CREATE OR REPLACE FUNCTION public.site_lead_intake(
  p_buyer uuid, p_pipeline uuid, p_stage uuid,
  p_name text, p_phone text, p_form text, p_raw jsonb, p_idem text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  digits text := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');
  existing uuid;
  new_id uuid;
  s public.sequences;
  e public.sequence_enrollments;
  delay_hours integer;
BEGIN
  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'invalid_name' USING ERRCODE = '22023';
  END IF;
  IF length(digits) NOT BETWEEN 8 AND 15 THEN
    RAISE EXCEPTION 'invalid_phone' USING ERRCODE = '22023';
  END IF;
  IF p_idem IS NOT NULL AND btrim(p_idem) = '' THEN p_idem := NULL; END IF;

  PERFORM 1 FROM pipeline_stages st JOIN pipelines p ON p.id = st.pipeline_id
   WHERE st.id = p_stage AND st.pipeline_id = p_pipeline AND p.buyer_id = p_buyer;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid_target' USING ERRCODE = 'P0002'; END IF;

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

  SELECT id INTO existing FROM leads
   WHERE assigned_to = p_buyer AND platform = 'site' AND archived IS NOT TRUE
     AND phone_digits = digits AND created_at >= now() - interval '30 days'
   ORDER BY created_at DESC LIMIT 1;
  IF existing IS NOT NULL THEN
    RETURN jsonb_build_object('lead_id', existing, 'created', false, 'reason', 'phone_30d');
  END IF;

  -- Same buyer-before-lead lock order as enroll_sequence / suspension triggers.
  PERFORM 1 FROM buyers WHERE id = p_buyer FOR SHARE;
  INSERT INTO leads (name, phone, email, state, city, interest, campaign_name, form_name,
                     platform, raw_data, type, status, product_type, lead_language, assigned_to)
  VALUES (btrim(p_name), '+' || digits, '', '', '', 'Prospect do site WDT (vendedor)', 'Site WDT', p_form,
          'site', coalesce(p_raw, '{}'::jsonb) || jsonb_build_object('intake_idem', p_idem),
          'hot', 'assigned', 'lead', 'pt', p_buyer)
  RETURNING id INTO new_id;

  INSERT INTO pipeline_leads (lead_id, pipeline_id, stage_id, position, moved_at)
  VALUES (new_id, p_pipeline, p_stage, 0, now());

  -- New IDs only: every dedupe branch returned above. Never use the application's
  -- legacy autoEnrollByStage upsert, which can restart stopped/completed rows.
  -- Locks serialize disable/config changes; stable order avoids cross-sequence races.
  FOR s IN SELECT * FROM sequences
    WHERE buyer_id = p_buyer AND trigger_stage_id = p_stage AND enabled = true
    ORDER BY id FOR SHARE
  LOOP
    -- enroll_sequence guards AI only; legacy needs the same safety guard explicitly.
    IF public.ai_sequence_block(p_buyer, new_id, s.id, now()) IS NOT NULL THEN CONTINUE; END IF;
    IF s.mode = 'legacy' THEN
      SELECT st.delay_hours INTO delay_hours FROM sequence_steps st
       WHERE st.sequence_id = s.id ORDER BY st.step_order LIMIT 1;
      IF NOT FOUND THEN CONTINUE; END IF;
    ELSE
      -- Existing unique partial index allows only one active/paused AI per buyer/lead.
      IF EXISTS (SELECT 1 FROM sequence_enrollments WHERE buyer_id = p_buyer
        AND lead_id = new_id AND mode = 'ai_until_reply' AND status IN ('active', 'paused')) THEN CONTINUE; END IF;
      delay_hours := 0;
    END IF;
    e := public.enroll_sequence(p_buyer, s.id, new_id,
      now() + CASE WHEN s.mode = 'ai_until_reply'
        THEN make_interval(mins => coalesce((s.ai_config->>'initial_delay_minutes')::integer, 0))
        ELSE make_interval(hours => coalesce(delay_hours, 0)) END);
    IF s.mode = 'ai_until_reply' THEN
      UPDATE sequence_enrollments SET next_run_at = public.sequence_batch_next_window(e.id, e.next_run_at)
       WHERE id = e.id;
    END IF;
  END LOOP;

  -- Errors intentionally roll back all three writes. A retry can never find a
  -- newly-created lead whose required enrollment failed in a previous request.
  RETURN jsonb_build_object('lead_id', new_id, 'created', true, 'reason', 'created');
END $$;

REVOKE ALL ON FUNCTION public.site_lead_intake(uuid, uuid, uuid, text, text, text, jsonb, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.site_lead_intake(uuid, uuid, uuid, text, text, text, jsonb, text) TO service_role;
