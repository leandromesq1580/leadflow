-- 088: a determinação do dono (087) vale também para leads que já haviam conversado por WhatsApp
-- antes dela (o dono mandou ligar para todos). Só mensagens do lead DEPOIS da determinação bloqueiam.
create or replace function public.wdt_claim(p_phones text[],p_literal text,p_open boolean,p_east boolean default false)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare f wdt_followups; l leads; msg text;
begin
 perform pg_advisory_xact_lock(hashtextextended('jarvis-call:global',0));
 for f in update wdt_followups set state='uncertain',finished=now() where (state='calling' and attempted<now()-interval '3 minutes')
    or (state='waiting' and attempted<now()-interval '45 minutes') returning * loop
   insert into follow_ups(lead_id,buyer_id,type,description,status,completed_at) select f.lead_id,'00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f','note','Jarvis • Resultado incerto. Revisar; sem rediscagem.','completed',now()
     where exists(select from leads where id=f.lead_id and assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f');
 end loop;
 if (p_open is not true and p_east is not true) or exists(select from jarvis_call_queue where claimed_at>now()-interval '65 seconds')
 or exists(select from wdt_followups where state in ('calling','waiting') or attempted>now()-interval '65 seconds') then return null; end if;
 select * into f from wdt_followups w where state='pending' and not exists(select from jarvis_call_queue q where q.lead_id=w.lead_id and q.status='called' and q.claimed_at>now()-interval '2 hours')
   and (p_open is true or exists(select from wdt_proofs g where g.lead_id=w.lead_id and g.proof->>'channel'='owner_directive' and substr(w.phone,3,3)=any(array['201','203','207','212','215','216','231','234','239','240','248','267','269','272','276','281','301','302','304','305','309','312','313','314','315','316','317','318','319','320','321','330','331','334','336','337','339','346','347','351','352','361','386','401','402','404','405','407','408','409','410','412','413','414','415','417','419','423','424','430','432','434','440','443','463','469','470','475','478','479','484','502','504','508','513','515','516','517','518','540','551','561','563','567','570','571','573','574','580','585','586','601','603','606','607','608','609','610','612','614','615','616','617','618','630','631','636','641','646','651','660','662','678','682','689','701','703','704','706','708','713','715','716','717','718','724','727','731','732','734','737','740','754','757','763','769','770','772','773','774','781','786','802','803','804','806','810','812','813','814','815','816','817','828','830','832','843','847','848','850','854','856','859','860','862','863','864','865','870','878','901','903','904','906','908','910','912','913','914','915','917','918','919','920','925','931','936','937','938','940','941','947','952','954','959','972','973','978','979','980','984','985'])))
   order by moved limit 1 for update skip locked;
 if not found then return null; end if;
 select * into l from leads where id=f.lead_id and assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' for update;
 if not found then update wdt_followups set state='blocked',finished=now() where token=f.token; return null; end if;
 if not exists(select from pipeline_leads c join pipelines p on p.id=c.pipeline_id where c.id=f.card and c.lead_id=f.lead_id and c.moved_at=f.moved
    and p.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and p.id='495bab83-f0b9-4e68-a3ec-61e6bfdebf18' and c.stage_id='7dc846f8-02ac-4620-9a0e-b5a41fa1cd74') or l.archived or l.contract_closed or l.assigned_to_member is not null
    or not exists(select from buyers where id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and auth_user_id=f.actor and is_active) then msg:='card alterado';
 elsif not coalesce(f.phone=any(p_phones),false) or l.phone_digits is distinct from substr(f.phone,2) or l.platform is distinct from 'site'
    or not exists(select from wdt_proofs where lead_id=l.id and phone=f.phone and accepted_at>now()-interval '30 days'
       and (proof->>'text'=p_literal or (proof->>'channel'='owner_directive' and proof->'granted'='true'::jsonb)))
    or f.moved<now()-interval '24 hours' or not wdt_contact_allowed(f.phone,true) then msg:='permissão, prazo ou telefone inválido';
 elsif exists(select from leads x where x.assigned_to='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and x.phone_digits=l.phone_digits and (
    exists(select from follow_ups a where a.lead_id=x.id and a.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and a.type='meeting' and a.completed_at is null and a.scheduled_at>now())
    or exists(select from whatsapp_messages a where a.buyer_id='00dcaf5a-aa2d-4bf5-8ea3-a42594e0af1f' and a.lead_id=x.id and a.direction='in' and a.sent_at>=l.created_at
       and a.sent_at>coalesce((select (g.proof->>'at')::timestamptz from wdt_proofs g where g.lead_id=l.id and g.proof->>'channel'='owner_directive'),l.created_at-interval '1 second'))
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
revoke all on function public.wdt_claim(text[],text,boolean,boolean) from public,anon,authenticated;
grant execute on function public.wdt_claim(text[],text,boolean,boolean) to service_role;
