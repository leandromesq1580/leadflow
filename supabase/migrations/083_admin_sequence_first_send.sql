-- Deliberately narrow: one immediate legacy WhatsApp template, no enrollment.
-- A durable reservation is never reclaimed: ambiguity requires reconciliation.
CREATE TABLE public.admin_sequence_first_sends (
 operation_id uuid PRIMARY KEY,
 actor_auth_id uuid NOT NULL,
 buyer_id uuid NOT NULL REFERENCES public.buyers(id),
 lead_id uuid NOT NULL REFERENCES public.leads(id),
 sequence_id uuid NOT NULL REFERENCES public.sequences(id),
 snapshot jsonb NOT NULL,
 body text NOT NULL CHECK(length(btrim(body)) BETWEEN 1 AND 10000),
 from_phone text NOT NULL, to_phone text NOT NULL,
 acknowledged_reply_at timestamptz,
 state text NOT NULL DEFAULT 'attempting' CHECK(state IN ('attempting','confirmed')),
 wa_message_id text UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(), confirmed_at timestamptz,
 UNIQUE(sequence_id,lead_id)
);
ALTER TABLE public.admin_sequence_first_sends ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_sequence_first_sends FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.admin_sequence_first_sends TO service_role;

CREATE FUNCTION public.admin_first_send_snapshot(p_actor uuid,p_buyer uuid,p_lead uuid,p_sequence uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE l leads; s sequences; t templates; st sequence_steps; b record; reply_at timestamptz; reply_count bigint; reasons jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM buyers WHERE auth_user_id=p_actor AND is_admin IS TRUE) THEN RAISE EXCEPTION 'admin_required'; END IF;
 SELECT * INTO l FROM leads WHERE id=p_lead;
 SELECT * INTO s FROM sequences WHERE id=p_sequence;
 SELECT id,name,email,phone,is_active INTO b FROM buyers WHERE id=p_buyer;
 SELECT * INTO st FROM sequence_steps WHERE sequence_id=p_sequence ORDER BY step_order LIMIT 1;
 SELECT * INTO t FROM templates WHERE id=st.template_id;
 SELECT jsonb_agg(reason ORDER BY reason) INTO reasons FROM ai_sequence_suppressions WHERE lead_id=p_lead;
 IF l.id IS NULL OR s.id IS NULL OR b.id IS NULL OR b.is_active IS DISTINCT FROM true
 OR l.assigned_to IS DISTINCT FROM p_buyer OR l.assigned_to_member IS NOT NULL
 OR l.archived IS DISTINCT FROM false OR l.sms_opted_out IS DISTINCT FROM false OR l.contract_closed IS TRUE
 OR s.enabled IS DISTINCT FROM true
 OR s.buyer_id IS DISTINCT FROM p_buyer OR s.mode IS DISTINCT FROM 'legacy'
 OR st.step_order IS DISTINCT FROM 0 OR st.step_type IS DISTINCT FROM 'send_template'
 OR st.delay_hours IS DISTINCT FROM 0 OR st.custom_body IS NOT NULL
 OR (SELECT count(*) FROM sequence_steps WHERE sequence_id=p_sequence)<>1
 OR t.id IS NULL OR t.type IS DISTINCT FROM 'whatsapp'
 OR NOT (t.buyer_id=p_buyer OR (t.is_system IS TRUE AND t.buyer_id IS NULL)) IS TRUE
 OR EXISTS(SELECT 1 FROM ai_sequence_suppressions WHERE lead_id=p_lead AND reason<>'replied')
 OR EXISTS(SELECT 1 FROM sequence_enrollments WHERE lead_id=p_lead AND sequence_id=p_sequence)
 OR EXISTS(SELECT 1 FROM sequence_enrollments WHERE lead_id=p_lead AND status IN ('active','paused'))
 OR EXISTS(SELECT 1 FROM whatsapp_messages WHERE lead_id=p_lead AND direction='out')
 OR EXISTS(SELECT 1 FROM sms_messages WHERE lead_id=p_lead AND direction='out')
 THEN RAISE EXCEPTION 'first_send_blocked'; END IF;
 SELECT max(at),count(*) INTO reply_at,reply_count FROM (
   SELECT sent_at at FROM whatsapp_messages WHERE lead_id=p_lead AND direction='in'
   UNION ALL SELECT created_at FROM sms_messages WHERE lead_id=p_lead AND direction='in'
 ) replies;
 -- A suppression without an attributable reply cannot be acknowledged safely.
 IF reasons IS NOT NULL AND reply_at IS NULL THEN RAISE EXCEPTION 'first_send_blocked'; END IF;
 RETURN jsonb_build_object('lead',to_jsonb(l),'sequence',to_jsonb(s),'step',to_jsonb(st),
   'template',to_jsonb(t),'buyer',to_jsonb(b),'reply_at',reply_at,'reply_count',reply_count,'suppressions',reasons);
END $$;

CREATE FUNCTION public.claim_admin_first_send(p_actor uuid,p_buyer uuid,p_lead uuid,p_sequence uuid,
 p_operation uuid,p_snapshot jsonb,p_body text,p_from text,p_to text,p_ack timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE current_snapshot jsonb; inserted uuid;
BEGIN
 -- Same lead lock is taken by the enrollment trigger below. Unique constraints,
 -- not the preliminary reads, exclude concurrent requests/new operation IDs.
 PERFORM 1 FROM leads WHERE id=p_lead FOR UPDATE;
 PERFORM 1 FROM sequences WHERE id=p_sequence FOR UPDATE;
 PERFORM 1 FROM sequence_steps WHERE sequence_id=p_sequence FOR UPDATE;
 PERFORM 1 FROM templates WHERE id=(p_snapshot->'template'->>'id')::uuid FOR SHARE;
 PERFORM 1 FROM buyers WHERE id=p_buyer FOR SHARE;
 IF NOT EXISTS(SELECT 1 FROM buyers WHERE auth_user_id=p_actor AND is_admin IS TRUE) THEN RAISE EXCEPTION 'admin_required'; END IF;
 IF EXISTS(SELECT 1 FROM admin_sequence_first_sends WHERE operation_id=p_operation OR (sequence_id=p_sequence AND lead_id=p_lead)) THEN RETURN false; END IF;
 current_snapshot:=admin_first_send_snapshot(p_actor,p_buyer,p_lead,p_sequence);
 IF current_snapshot IS DISTINCT FROM p_snapshot THEN RAISE EXCEPTION 'snapshot_changed'; END IF;
 IF (current_snapshot->>'reply_at')::timestamptz IS DISTINCT FROM p_ack THEN RAISE EXCEPTION 'reply_ack_required'; END IF;
 IF p_from !~ '^[1-9][0-9]{7,14}$' OR p_to !~ '^[1-9][0-9]{7,14}$'
 OR p_to IS DISTINCT FROM regexp_replace(current_snapshot->'lead'->>'phone','[^0-9]','','g')
 THEN RAISE EXCEPTION 'invalid_phone'; END IF;
 INSERT INTO admin_sequence_first_sends(operation_id,actor_auth_id,buyer_id,lead_id,sequence_id,snapshot,body,from_phone,to_phone,acknowledged_reply_at)
 VALUES(p_operation,p_actor,p_buyer,p_lead,p_sequence,p_snapshot,p_body,p_from,p_to,p_ack)
 ON CONFLICT DO NOTHING RETURNING operation_id INTO inserted;
 RETURN inserted IS NOT NULL;
END $$;

CREATE FUNCTION public.finish_admin_first_send(p_operation uuid,p_wa text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE r admin_sequence_first_sends;
BEGIN
 SELECT * INTO r FROM admin_sequence_first_sends WHERE operation_id=p_operation FOR UPDATE;
 IF r.operation_id IS NULL OR p_wa IS NULL OR length(p_wa) NOT BETWEEN 1 AND 512 OR p_wa ~ '\s' THEN RETURN false; END IF;
 IF r.state='confirmed' THEN RETURN r.wa_message_id=p_wa; END IF;
 INSERT INTO whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,wa_message_id,status)
 VALUES(r.buyer_id,r.lead_id,'out',r.from_phone,r.to_phone,r.body,p_wa,'sent');
 INSERT INTO follow_ups(lead_id,buyer_id,type,description,completed_at)
 VALUES(r.lead_id,r.buyer_id,'whatsapp','[Admin] Primeiro passo pontual (sem inscrição)',now());
 UPDATE admin_sequence_first_sends SET state='confirmed',wa_message_id=p_wa,confirmed_at=now() WHERE operation_id=p_operation;
 RETURN true;
END $$;

CREATE FUNCTION public.guard_admin_first_send_enrollment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 -- Enrollment identity is fixed. UPDATE already owns the enrollment row: taking
 -- the lead lock here reverses inbound's lead -> enrollment order and deadlocks.
 -- Reject retargeting rather than letting UPDATE bypass the INSERT reservation.
 IF TG_OP='UPDATE' THEN
  IF (NEW.lead_id,NEW.sequence_id,NEW.buyer_id) IS DISTINCT FROM (OLD.lead_id,OLD.sequence_id,OLD.buyer_id)
  THEN RAISE EXCEPTION 'enrollment_identity_immutable'; END IF;
  RETURN NEW;
 END IF;
 -- INSERT has no existing enrollment row lock. Serialize with admin claim and
 -- inbound using lead -> enrollment, compatible with outbound FK KEY SHARE.
 PERFORM 1 FROM leads WHERE id=NEW.lead_id FOR NO KEY UPDATE;
 IF EXISTS(SELECT 1 FROM admin_sequence_first_sends WHERE sequence_id=NEW.sequence_id AND lead_id=NEW.lead_id)
 THEN RAISE EXCEPTION 'first_send_reserved'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_admin_first_send_enrollment BEFORE INSERT OR UPDATE OF lead_id,sequence_id,buyer_id ON public.sequence_enrollments
FOR EACH ROW EXECUTE FUNCTION public.guard_admin_first_send_enrollment();
REVOKE ALL ON FUNCTION public.admin_first_send_snapshot(uuid,uuid,uuid,uuid),
 public.claim_admin_first_send(uuid,uuid,uuid,uuid,uuid,jsonb,text,text,text,timestamptz),
 public.finish_admin_first_send(uuid,text),public.guard_admin_first_send_enrollment() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.admin_first_send_snapshot(uuid,uuid,uuid,uuid),
 public.claim_admin_first_send(uuid,uuid,uuid,uuid,uuid,jsonb,text,text,text,timestamptz),
 public.finish_admin_first_send(uuid,text) TO service_role;
