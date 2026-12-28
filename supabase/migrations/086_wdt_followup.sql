-- Follow-up da WDT. Sem varredura de colunas nem backfill; somente RPCs de servidor.
create table public.wdt_proofs(
 lead_id uuid primary key references public.leads(id), phone text not null, proof jsonb not null,
 accepted_at timestamptz not null default now());
create table public.wdt_followups(
 lead_id uuid primary key references public.leads(id), card uuid not null, phone text not null,
 actor uuid not null, moved timestamptz not null, token uuid unique not null default gen_random_uuid(),
 state text not null default 'pending', attempted timestamptz, call_id text unique,
 receipt jsonb, finished timestamptz);
create index wdt_followup_phone on public.wdt_followups(phone);
create table public.wdt_suppressions(phone text primary key, reason text not null, recorded timestamptz not null default now());
alter table public.wdt_proofs enable row level security;
alter table public.wdt_followups enable row level security;
alter table public.wdt_suppressions enable row level security;
revoke all on public.wdt_proofs,public.wdt_followups,public.wdt_suppressions from public,anon,authenticated;
grant select on public.wdt_followups to service_role;

create function public.wdt_site_intake(p_buyer uuid,p_pipeline uuid,p_stage uuid,p_name text,p_phone text,p_form text,p_raw jsonb,p_idem text,p_authorized boolean)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r jsonb; v jsonb:=p_raw->'voice_consent'; tel text:='+'||regexp_replace(p_phone,'[^0-9]','','g');
begin
 r:=site_lead_intake(p_buyer,p_pipeline,p_stage,p_name,p_phone,p_form,p_raw,p_idem);
 if (r->>'created')::boolean and p_authorized and p_buyer='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and p_pipeline='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and p_stage='8c96c75f-9a8c-4b13-b68b-2cb1afe67c17'
    and p_form='wdtagencia.digital/vendedor' and nullif(p_idem,'') is not null and p_raw->>'source'='site_intake'
    and v->>'version'='wdt-voice-v1' and v->>'scope'='vendedor_initial_and_followup'
    and v->'granted'='true'::jsonb and v->>'phone'=tel and length(v->>'text')>0
    and abs(extract(epoch from (now()-(v->>'at')::timestamptz)))<=300 then
   insert into wdt_proofs(lead_id,phone,proof) values((r->>'lead_id')::uuid,tel,v);
 end if;
 return r;
end $$;

create function public.wdt_contact_allowed(p_phone text,p_voice boolean)
returns boolean language sql stable security definer set search_path=public,pg_temp as $$
 select p_phone ~ '^[+][1-9][0-9]{7,14}$'
 and not exists(select from wdt_suppressions where phone=p_phone)
 and not exists(select from leads l where l.assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and l.phone_digits=substr(p_phone,2)
   and (l.sms_opted_out or exists(select from ai_sequence_suppressions s where s.buyer_id=l.assigned_to and s.lead_id=l.id and s.reason='optout')))
 and (not p_voice or not exists(select from wdt_followups where phone=p_phone and state in ('calling','waiting','uncertain','unknown','booked')))
$$;

-- Bloqueio persistente da campanha mesmo em nova inscrição do mesmo telefone.
create function public.wdt_stop_sequence() returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if new.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and new.status='active' and exists(
   select from leads l where l.id=new.lead_id and (exists(select from wdt_suppressions s where s.phone='+'||l.phone_digits)
   or exists(select from wdt_followups f where f.phone='+'||l.phone_digits and f.state in ('pending','calling','waiting','uncertain','unknown','booked')))) then
   new.status:='stopped'; new.stop_reason:='manual'; new.completed_at:=now();
 end if;
 return new;
end $$;
create trigger wdt_stop_sequence before insert or update of status on public.sequence_enrollments for each row execute function public.wdt_stop_sequence();

create function public.wdt_manual_move(p_card uuid,p_old uuid,p_position integer,p_actor uuid,p_phones text[])
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c pipeline_leads; l leads; tel text; note text;
begin
 if not exists(select from buyers where id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and auth_user_id=p_actor and is_active) then raise exception 'owner required'; end if;
 select * into c from pipeline_leads where id=p_card and pipeline_id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and stage_id=p_old and stage_id<>'7dc846f8-02ac-4620-9a0e-b5a41fa1cd74' for update;
 if not found or not exists(select from pipelines p join pipeline_stages s on s.pipeline_id=p.id where p.id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and p.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and s.id='7dc846f8-02ac-4620-9a0e-b5a41fa1cd74') then raise exception 'card changed'; end if;
 select * into strict l from leads where id=c.lead_id and assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' for update;
 tel:='+'||l.phone_digits;
 perform pg_advisory_xact_lock(hashtextextended('wdt:'||tel,0));
 update pipeline_leads set stage_id='7dc846f8-02ac-4620-9a0e-b5a41fa1cd74',position=coalesce(p_position,0),moved_at=clock_timestamp() where id=p_card returning * into c;
 if not coalesce(tel=any(p_phones),false) then note:='Sem ligação: fora do piloto.';
 elsif not exists(select from wdt_proofs where lead_id=l.id and phone=tel) then note:='Sem ligação: falta autorização de voz para retorno.';
 elsif not wdt_contact_allowed(tel,true) or exists(select from wdt_followups where lead_id=l.id or (phone=tel and moved>now()-interval '30 days')) then note:='Sem ligação: contato protegido ou retorno já solicitado.';
 else
   insert into wdt_followups(lead_id,card,phone,actor,moved) values(l.id,c.id,tel,p_actor,c.moved_at);
   update sequence_enrollments set status='stopped',stop_reason='manual',completed_at=now()
     where buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and lead_id=l.id and sequence_id='1436626d-dc57-4782-990e-c5496317802a' and status in ('active','paused') and delivery_status='idle';
   note:='Retorno solicitado. Aguardando verificação para ligar.';
 end if;
 insert into follow_ups(lead_id,buyer_id,type,description,status,completed_at) values(l.id,'00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f','note','Jarvis • '||note,'completed',now());
 return to_jsonb(c);
end $$;

create function public.wdt_initial_allowed(p_lead uuid,p_phone text) returns boolean language sql stable security definer set search_path=public,pg_temp as $$
 select wdt_contact_allowed(p_phone,true) and exists(select from wdt_proofs g join leads l on l.id=g.lead_id
   join pipeline_leads c on c.lead_id=l.id where g.lead_id=p_lead and g.phone=p_phone and l.phone_digits=substr(p_phone,2)
   and c.pipeline_id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and c.stage_id='8c96c75f-9a8c-4b13-b68b-2cb1afe67c17' and l.assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and not l.archived and not l.contract_closed
   and g.accepted_at>now()-interval '2 days') and not exists(select from wdt_followups where lead_id=p_lead)
$$;

create function public.wdt_claim(p_phones text[],p_literal text,p_open boolean)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare f wdt_followups; l leads; msg text;
begin
 perform pg_advisory_xact_lock(hashtextextended('jarvis-call:global',0));
 for f in update wdt_followups set state='uncertain',finished=now() where (state='calling' and attempted<now()-interval '3 minutes')
    or (state='waiting' and attempted<now()-interval '45 minutes') returning * loop
   insert into follow_ups(lead_id,buyer_id,type,description,status,completed_at) select f.lead_id,'00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f','note','Jarvis • Resultado incerto. Revisar; sem rediscagem.','completed',now()
     where exists(select from leads where id=f.lead_id and assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f');
 end loop;
 if p_open is not true or exists(select from jarvis_call_queue where claimed_at>now()-interval '65 seconds')
 or exists(select from wdt_followups where state in ('calling','waiting') or attempted>now()-interval '65 seconds') then return null; end if;
 select * into f from wdt_followups where state='pending' and not exists(select from jarvis_call_queue q where q.lead_id=wdt_followups.lead_id and q.status='called' and q.claimed_at>now()-interval '2 hours') order by moved limit 1 for update skip locked;
 if not found then return null; end if;
 select * into l from leads where id=f.lead_id and assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' for update;
 if not found then update wdt_followups set state='blocked',finished=now() where token=f.token; return null; end if;
 if not exists(select from pipeline_leads c join pipelines p on p.id=c.pipeline_id where c.id=f.card and c.lead_id=f.lead_id and c.moved_at=f.moved
    and p.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and p.id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and c.stage_id='7dc846f8-02ac-4620-9a0e-b5a41fa1cd74') or l.archived or l.contract_closed or l.assigned_to_member is not null
    or not exists(select from buyers where id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and auth_user_id=f.actor and is_active) then msg:='card alterado';
 elsif not coalesce(f.phone=any(p_phones),false) or l.phone_digits is distinct from substr(f.phone,2) or l.platform is distinct from 'site'
    or not exists(select from wdt_proofs where lead_id=l.id and phone=f.phone and proof->>'text'=p_literal and accepted_at>now()-interval '30 days')
    or f.moved<now()-interval '24 hours' or not wdt_contact_allowed(f.phone,true) then msg:='permissão, prazo ou telefone inválido';
 elsif exists(select from leads x where x.assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and x.phone_digits=l.phone_digits and (
    exists(select from follow_ups a where a.lead_id=x.id and a.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and a.type='meeting' and a.completed_at is null and a.scheduled_at>now())
    or exists(select from whatsapp_messages a where a.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and a.lead_id=x.id and a.direction='in' and a.sent_at>=l.created_at)
    or exists(select from sms_messages a where a.lead_id=x.id and a.direction='in' and a.created_at>=l.created_at)
    or exists(select from sequence_enrollments a where a.lead_id=x.id and a.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and (a.delivery_status in ('sending','unknown') or a.status='active'))
    or exists(select from jarvis_call_queue q where q.lead_id=x.id and (q.status in ('calling','pending','uncertain') or q.claimed_at>now()-interval '2 hours'))))
 then msg:='há reunião, resposta, contato recente ou tentativa em aberto'; end if;
 if msg is not null then
   update wdt_followups set state='blocked',finished=now() where token=f.token;
   insert into follow_ups(lead_id,buyer_id,type,description,status,completed_at) values(l.id,'00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f','note','Jarvis • Não ligou: '||msg||'. Revisar.','completed',now());return null;
 end if;
 update wdt_followups set state='calling',attempted=clock_timestamp() where token=f.token;
 return jsonb_build_object('token',f.token,'name',l.name,'phone',f.phone);
end $$;

create function public.wdt_finish(p_token uuid,p_state text,p_call text,p_note text,p_receipt jsonb,p_expected text)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare f wdt_followups; dst uuid; valid_lead boolean;
begin
 select * into f from wdt_followups where token=p_token for update;
 if not found or p_state is null then return false; end if;
 if f.state='calling' and p_state='waiting' and nullif(p_call,'') is not null then
    update wdt_followups set state='waiting',call_id=p_call where token=p_token; return true;
 end if;
 if not ((f.state='calling' and p_state='uncertain') or (f.state='waiting' and p_state in ('booked','declined','do_not_contact','interested','busy','no_answer','unknown'))) then return false; end if;
 if f.state='waiting' and f.call_id is distinct from p_expected then return false; end if;
 if p_state='booked' and not coalesce(p_receipt->>'status'='confirmed' and length(p_receipt->>'eventId')=64 and (p_receipt->>'start')::timestamptz>now(),false) then return false; end if;
 update wdt_followups set state=p_state,receipt=p_receipt,finished=now() where token=p_token;
 if p_state in ('declined','do_not_contact') then
   insert into wdt_suppressions(phone,reason) values(f.phone,p_state) on conflict(phone) do update set reason=case when excluded.reason='do_not_contact' then excluded.reason else wdt_suppressions.reason end;
   dst:='e6597474-a18e-4d8e-a779-a794086ab2c6';
 elsif p_state='booked' then dst:='11183abb-a072-4760-9033-a0c8b12c1725'; end if;
 if dst is not null then
   update sequence_enrollments e set status='stopped',stop_reason='manual',completed_at=now()
    where e.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and e.status in ('active','paused') and exists(select from leads l where l.id=e.lead_id and l.phone_digits=substr(f.phone,2));
 end if;
 select exists(select from leads l where l.id=f.lead_id and l.assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and l.phone_digits=substr(f.phone,2) and not l.archived and not l.contract_closed) into valid_lead;
 if valid_lead then
  if dst is not null then
    update pipeline_leads set stage_id=dst,moved_at=clock_timestamp(),position=0 where id=f.card and pipeline_id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and lead_id=f.lead_id and stage_id='7dc846f8-02ac-4620-9a0e-b5a41fa1cd74' and moved_at=f.moved
      and exists(select from pipeline_stages s join pipelines p on p.id=s.pipeline_id where s.id=dst and p.id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and p.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f');
  end if;
  insert into follow_ups(lead_id,buyer_id,type,description,status,completed_at) values(f.lead_id,'00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f','note','Jarvis • '||left(coalesce(p_note,p_state),900),'completed',now());
 end if;
 return true;
end $$;

create function public.wdt_next() returns jsonb language sql security definer set search_path=public,pg_temp as $$
 select jsonb_build_object('token',token,'call_id',call_id,'phone',phone) from wdt_followups
 where state='waiting' and attempted>=now()-interval '45 minutes' order by attempted limit 1
$$;

revoke all on function public.wdt_stop_sequence() from public,anon,authenticated;
revoke all on function public.wdt_site_intake(uuid,uuid,uuid,text,text,text,jsonb,text,boolean) from public,anon,authenticated;
grant execute on function public.wdt_site_intake(uuid,uuid,uuid,text,text,text,jsonb,text,boolean) to service_role;
revoke all on function public.wdt_manual_move(uuid,uuid,integer,uuid,text[]) from public,anon,authenticated;
grant execute on function public.wdt_manual_move(uuid,uuid,integer,uuid,text[]) to service_role;
revoke all on function public.wdt_contact_allowed(text,boolean) from public,anon,authenticated;
grant execute on function public.wdt_contact_allowed(text,boolean) to service_role;
revoke all on function public.wdt_initial_allowed(uuid,text) from public,anon,authenticated;
grant execute on function public.wdt_initial_allowed(uuid,text) to service_role;
revoke all on function public.wdt_claim(text[],text,boolean) from public,anon,authenticated;
grant execute on function public.wdt_claim(text[],text,boolean) to service_role;
revoke all on function public.wdt_finish(uuid,text,text,text,jsonb,text) from public,anon,authenticated;
grant execute on function public.wdt_finish(uuid,text,text,text,jsonb,text) to service_role;
revoke all on function public.wdt_next() from public,anon,authenticated;
grant execute on function public.wdt_next() to service_role;
