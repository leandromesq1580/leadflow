-- 091: botão único "Entrar em contato" de /vendedor também é pedido explícito de ligação agora.
-- Única mudança sobre 089: aceita o novo rótulo literal do botão. Mesmo aviso, prova privada, etapas, opt-out e travas.
create or replace function public.wdt_call_now_allowed(p_lead uuid, p_phone text, p_proof jsonb)
returns boolean language sql stable security definer set search_path=public,pg_temp as $$
  select wdt_contact_allowed(p_phone,true) and exists (
    select 1 from wdt_proofs g
    join leads l on l.id=g.lead_id
    join pipeline_leads c on c.lead_id=l.id
    cross join lateral (
      -- A única resposta compatível é o modelo exato de /obrigado, do mesmo número.
      select count(*) as total, count(*) filter (where m.direction='in' and m.lead_id=l.id
        and regexp_replace(m.from_phone,'[^0-9]','','g')=l.phone_digits
        and m.media_url is null and m.sent_at>=g.accepted_at
        and m.body='Olá! Sou '||l.name||case when coalesce(l.raw_data->>'empresa','')=''
          then '' else ', da '||(l.raw_data->>'empresa') end||
          '. Acabei de pedir uma demonstração do Vendedor 24/7 e quero combinar o horário.') as matching
      from whatsapp_messages m where m.buyer_id=l.assigned_to and m.sent_at>=g.accepted_at
        and (m.lead_id=l.id or regexp_replace(case when m.direction='in' then m.from_phone else m.to_phone end,'[^0-9]','','g')=l.phone_digits)
    ) wa
    where g.lead_id=p_lead and g.phone=p_phone and l.phone_digits=substr(p_phone,2)
      and l.assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and l.assigned_to_member is null
      and l.platform='site' and l.form_name='wdtagencia.digital/vendedor' and not l.archived and not l.contract_closed
      and g.proof=p_proof and g.proof=l.raw_data->'voice_consent' and g.proof->>'action' in ('Quero uma ligação agora','Entrar em contato')
      and g.proof->'granted'='true'::jsonb and g.proof->>'phone'=p_phone and not (g.proof ? 'channel')
      and g.proof->>'version'='wdt-voice-v1' and g.proof->>'scope'='vendedor_initial_and_followup'
      and g.accepted_at between now()-interval '2 days' and now()
      and c.pipeline_id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18'
      and wa.total=wa.matching and wa.total<=1
      and ((c.stage_id='8c96c75f-9a8c-4b13-b68b-2cb1afe67c17' and c.moved_at=g.accepted_at)
        or (c.stage_id='093ce3b2-7ffd-47c2-86e0-5efaee20d508' and wa.matching=1
          and c.moved_at=c.sequence_reply_moved_at and c.moved_at>=g.accepted_at
          and exists(select from sequence_reply_moves r where r.lead_id=l.id and r.buyer_id=l.assigned_to
            and r.status='moved' and r.finished_at=c.moved_at)))
      and not exists(select from appointments a where a.lead_id=l.id)
      and not exists(select from follow_ups f where f.lead_id=l.id)
      and not exists(select from wdt_followups f where f.lead_id=l.id)
      and not exists(select from sms_messages s where s.lead_id=l.id and s.created_at>=g.accepted_at)
  )
$$;
revoke all on function public.wdt_call_now_allowed(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.wdt_call_now_allowed(uuid,text,jsonb) to service_role;
