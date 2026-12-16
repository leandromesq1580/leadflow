/* eslint-disable @typescript-eslint/no-require-imports -- Offline SQL fixture. */
const { readFileSync, existsSync } = require('node:fs')
const buyer = '00000000-0000-4000-8000-000000000001'
const pipe = '00000000-0000-4000-8000-000000000002'
const stage = '00000000-0000-4000-8000-000000000003'
const migration = 'supabase/migrations/084_site_lead_sequence_enrollment.sql'
const read = name => readFileSync('supabase/migrations/' + name, 'utf8')
function fixtureSql() {
 const base = read('006_inbox_sequences_ai_push.sql')
 // Real 071 guard wrapper only: unrelated paid-redelivery tables/RPCs are not needed.
 const paid = read('071_admin_new_lead_assignment.sql')
 const guard = paid.slice(paid.indexOf('ALTER FUNCTION public.ai_sequence_block'), paid.indexOf('-- Acquire before the old AFTER'))
 return `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 CREATE SCHEMA auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'select null::uuid';
 CREATE FUNCTION uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'select gen_random_uuid()';
 CREATE TABLE buyers(id uuid primary key,auth_user_id uuid,is_active boolean default true,is_admin boolean default false);
 CREATE TABLE leads(id uuid primary key default gen_random_uuid(),name text,phone text,email text,state text,city text,interest text,campaign_name text,form_name text,platform text,raw_data jsonb,type text,status text,product_type text,lead_language text,assigned_to uuid,assigned_to_member uuid,archived boolean default false,contract_closed boolean default false,sms_opted_out boolean default false,created_at timestamptz default now(),assigned_at timestamptz,meta_lead_id text,notified_at timestamptz,phone_digits text generated always as (regexp_replace(coalesce(phone,''),'[^0-9]','','g')) stored);
 CREATE TABLE pipelines(id uuid primary key,buyer_id uuid);
 CREATE TABLE pipeline_stages(id uuid primary key,pipeline_id uuid,name text);
 CREATE TABLE pipeline_leads(id uuid primary key default gen_random_uuid(),lead_id uuid references leads(id),pipeline_id uuid,stage_id uuid,position int,moved_at timestamptz default now(),unique(lead_id,pipeline_id));
 CREATE TABLE templates(id uuid primary key,buyer_id uuid,is_system boolean,type text default 'whatsapp');
 CREATE TABLE sms_messages(id uuid primary key default gen_random_uuid(),lead_id uuid,direction text,body text,created_at timestamptz default now());
 ` + base.slice(0,base.indexOf('-- AI LEAD SCORING')) +
 ['052_ai_sequences_until_reply.sql','053_ai_suppression_resolution.sql','054_sequence_batch_pacing.sql','055_sequence_batch_completion_clock.sql','056_sequence_reply_stage.sql','058_sequence_proven_rejection.sql','060_sequence_six_per_fifteen.sql','081_site_lead_intake.sql'].map(read).join('\n') +
 ("CREATE TABLE admin_new_lead_assignments(lead_id uuid,assigned_at timestamptz);" + guard + read('073_legacy_sequence_internal_owner.sql')) +
 (existsSync(migration) ? readFileSync(migration,'utf8') : '') + `
 INSERT INTO buyers(id) VALUES('${buyer}');
 INSERT INTO pipelines VALUES('${pipe}','${buyer}');
 INSERT INTO pipeline_stages(id,pipeline_id,name) VALUES('${stage}','${pipe}','Primeiro Contato');`
}
const intake = `select site_lead_intake('${buyer}','${pipe}','${stage}','Synthetic','15555550101','fixture','{}','one') r`
module.exports = { fixtureSql, buyer, pipe, stage, intake, migration }
