-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0005_campaigns_calls.sql
create table public.campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  kind text not null default 'bulk' check (kind in ('bulk','instant','callbacks','automation')), -- the last three are always on
  mission text not null,                           -- which of the agent's missions this campaign runs (docs/05 §3.1). No default: never guess a job
  purpose text not null default 'promotional' references public.compliance_rules(purpose), -- copied from the mission, never typed in
  brief text not null default '',                  -- the admin's plain-language instruction for this run
  agent_id uuid not null,
  agent_version_id uuid,                           -- null = always the agent's live version at dial time
  phone_number_id uuid not null,
  status text not null default 'draft' check (status in ('draft','scheduled','running','paused','completed','canceled')),
  pause_reason text,                               -- user | credits | provider | compliance | quality | pilot
  priority int not null default 5 check (priority between 1 and 9), -- 9 = first. instant campaigns use 9
  max_concurrent int not null default 5 check (max_concurrent between 1 and 1000),
  timezone text not null default 'Asia/Kolkata',
  window_start time not null default '10:00',
  window_end time not null default '20:00',
  days_of_week int[] not null default '{1,2,3,4,5,6}', -- ISO: 1 = Monday
  blackout_dates date[] not null default '{}',
  pilot_size int check (pilot_size between 1 and 500),             -- call this many people first, then pause and show the result
  max_new_per_day int check (max_new_per_day >= 1),                -- as many new people a day as the team can follow up
  missed_call_template_id uuid,                                    -- message after the first unanswered call; FK below
  retry_policy jsonb not null default '{"max_attempts":4,"no_answer_min":[60,240,1440],"busy_min":[15,60,240],"failed_min":[10,60]}'::jsonb,
  starts_at timestamptz,
  ends_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (window_start < window_end),
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id),
  foreign key (tenant_id, agent_version_id) references public.agent_versions (tenant_id, id),
  foreign key (tenant_id, phone_number_id) references public.phone_numbers (tenant_id, id)
);
create index campaigns_running_idx on public.campaigns (priority desc) where status = 'running';
create trigger campaigns_touch before update on public.campaigns for each row execute function app.touch_updated_at();
alter table public.lead_sources add constraint lead_sources_campaign_fk
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete set null (campaign_id);

-- Dial state machine per lead per campaign. Transitions: docs/05 §6.3.
create table public.campaign_leads (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  campaign_id uuid not null,
  lead_id uuid not null,
  state text not null default 'pending' check (state in
    ('pending','dialing','in_call','retry_wait','callback_wait','done','exhausted','blocked','canceled')),
  block_reason text,
  wave int not null default 1,                     -- batch order: wave 1 is called before wave 2
  context jsonb not null default '{}'::jsonb,      -- why this person, this time: {"booking":"2026-12-20T17:00+05:30"}
  attempts int not null default 0,
  first_attempt_at timestamptz,
  next_attempt_at timestamptz not null default now(),
  last_call_id uuid,
  outcome text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, lead_id),
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete cascade,
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete cascade
);
create index campaign_leads_due_idx on public.campaign_leads (campaign_id, state, wave, next_attempt_at) where state in ('pending','retry_wait','callback_wait');
create index campaign_leads_started_idx on public.campaign_leads (campaign_id, first_attempt_at) where attempts > 0;
create trigger campaign_leads_touch before update on public.campaign_leads for each row execute function app.touch_updated_at();

create table public.calls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  direction text not null check (direction in ('outbound','inbound')),
  campaign_id uuid,
  campaign_lead_id uuid,
  lead_id uuid,
  agent_id uuid not null,
  agent_version_id uuid not null,
  phone_number_id uuid not null,
  telephony_account_id uuid not null references public.telephony_accounts(id),
  mission text not null,                           -- the mission the call started with; switches are in call_turns
  customer_phone text not null,                    -- E.164, or 'anonymous' when the caller hides the number
  provider_request_id text unique,                 -- Plivo request_uuid: the only id we get when we place a call
  provider_call_uuid text unique,                  -- Plivo CallUUID, known from the first callback
  stream_id text,                                  -- Plivo streamId; also the lock that lets one socket own the call
  worker_id text,
  status text not null default 'dialing' check (status in
    ('dialing','ringing','in_progress','transferring','completed','failed','busy','no_answer','canceled')),
  outcome text,                                    -- AgentSpec outcome key, or a system outcome (docs/06 SYSTEM_OUTCOMES)
  ended_by text check (ended_by in ('agent','customer','supervisor','system','provider')),
  answered_by text not null default 'unknown' check (answered_by in ('human','machine','ivr','screening','unknown')),
  language text,
  fields jsonb not null default '{}'::jsonb,
  unsure_fields text[] not null default '{}',      -- the second reading after the call disagreed (docs/05 §6.5)
  intent text,
  interest_score int check (interest_score between 0 and 100),
  sentiment text check (sentiment in ('positive','neutral','negative')),
  summary text,
  next_action text,
  experiment_id uuid,
  arm text check (arm in ('control','candidate')),
  transfer_to_e164 text,
  transfer_reason text,
  recording_path text,                             -- bucket "recordings": <tenant_id>/<call_id>.wav
  error text,
  metrics jsonb not null default '{}'::jsonb,      -- CallMetrics (docs/06)
  duration_sec int,
  billed_sec int,                                  -- whole pulses
  max_seconds int,                                 -- how long this call may last: the limit, or what the remaining credits cover
  reserved_credits int not null default 0 check (reserved_credits >= 0),
  credits_used int,                                -- null until settled
  credits_settled_at timestamptz,
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete set null (campaign_id),
  foreign key (tenant_id, campaign_lead_id) references public.campaign_leads (tenant_id, id) on delete set null (campaign_lead_id),
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete set null (lead_id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id),
  foreign key (tenant_id, agent_version_id) references public.agent_versions (tenant_id, id)
);
create index calls_tenant_idx on public.calls (tenant_id, created_at desc);
create index calls_active_idx on public.calls (tenant_id, telephony_account_id)
  where status in ('dialing','ringing','in_progress','transferring');
create index calls_lead_idx on public.calls (lead_id, created_at desc);
create index calls_phone_idx on public.calls (tenant_id, customer_phone, created_at desc);
-- We never dial a person who is already on a call with us, across every campaign of the tenant. Inbound is not limited:
-- a family or an office can ring twice from one number, and hidden numbers all look the same.
create unique index calls_one_active_per_phone on public.calls (tenant_id, customer_phone)
  where direction = 'outbound' and status in ('dialing','ringing','in_progress','transferring');

create table public.call_turns (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  call_id uuid not null,
  seq int not null,
  role text not null check (role in ('agent','customer','system','supervisor')),
  text text not null,
  language text,
  node_id text,
  parts jsonb,                                     -- agent: what was chosen, [{"line":"ask_age"}]
  chunk_ids uuid[] not null default '{}',          -- knowledge used
  interrupted boolean not null default false,
  guardrail_hits text[] not null default '{}',
  latency jsonb,                                   -- TurnLatency (docs/06)
  stt_confidence real,
  started_ms int not null,                         -- ms from call answer
  created_at timestamptz not null default now(),
  unique (call_id, seq),
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete cascade
);

-- web -> voice worker control (hang up, transfer, whisper, monitor). Polled once per second by worker_id.
create table public.call_commands (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  call_id uuid not null,
  command text not null check (command in ('hangup','transfer','whisper','say_line','monitor_start','monitor_stop')),
  args jsonb not null default '{}'::jsonb,
  issued_by uuid not null,
  handled_at timestamptz,
  result text,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete cascade
);
create index call_commands_open_idx on public.call_commands (call_id) where handled_at is null;

create table public.calendars (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null,
  timezone text not null default 'Asia/Kolkata',
  slot_minutes int not null default 30 check (slot_minutes between 5 and 480),
  capacity int not null default 1 check (capacity between 1 and 500),
  weekly_hours jsonb not null default '{}'::jsonb, -- {"1":[["10:00","13:00"],["15:00","21:00"]], ...}
  closed_dates date[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (tenant_id, id)
);

create table public.appointments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  calendar_id uuid not null,
  lead_id uuid,
  call_id uuid,
  starts_at timestamptz not null,
  party_size int not null default 1 check (party_size between 1 and 500),
  status text not null default 'held' check (status in ('held','confirmed','canceled','no_show','completed')),
  hold_expires_at timestamptz,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, calendar_id) references public.calendars (tenant_id, id) on delete cascade,
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete set null (lead_id)
);
create index appointments_slot_idx on public.appointments (calendar_id, starts_at) where status in ('held','confirmed');

create table public.message_templates (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  channel text not null check (channel in ('whatsapp','sms')),
  name text not null,                              -- WhatsApp: approved template name
  language text not null default 'en',
  body text not null,                              -- with {{1}} placeholders
  variables text[] not null default '{}',          -- field keys in placeholder order
  dlt_template_id text,                            -- required for sms
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  check (channel <> 'sms' or dlt_template_id is not null),
  unique (tenant_id, channel, name, language)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  template_id uuid references public.message_templates(id) on delete set null,
  call_id uuid,
  lead_id uuid,
  channel text not null check (channel in ('whatsapp','sms')),
  to_e164 text not null,
  variables jsonb not null default '[]'::jsonb,
  status text not null default 'queued' check (status in ('queued','sent','delivered','read','failed')),
  provider_message_id text unique,
  error text,
  idempotency_key text not null unique,            -- e.g. call:<id>:booking_confirmation
  created_at timestamptz not null default now()
);

create table public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  url text not null check (url like 'https://%'),
  events text[] not null,
  secret_id uuid not null references public.secrets(id),
  enabled boolean not null default true,
  consecutive_failures int not null default 0,
  created_at timestamptz not null default now()
);

create table public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),   -- also the event id the receiver de-duplicates on
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  endpoint_id uuid not null references public.webhook_endpoints(id) on delete cascade,
  event text not null,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','delivered','failed')),
  response_code int,
  response_body text,                              -- first 1 KB, so the admin sees what their system answered
  attempts int not null default 0,
  created_at timestamptz not null default now()
);

alter table public.dnc_registry add constraint dnc_call_fk
  foreign key (source_call_id) references public.calls(id) on delete set null;
alter table public.campaigns add constraint campaigns_missed_template_fk
  foreign key (missed_call_template_id) references public.message_templates(id) on delete set null;

-- Work for people: hot leads, promised callbacks, questions the agent could not answer, complaints.
create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  kind text not null check (kind in ('hot_lead','callback','question','complaint','ticket','check_result')),
  title text not null check (length(title) between 1 and 200),
  detail text not null default '',
  urgent boolean not null default false,
  status text not null default 'open' check (status in ('open','done','dismissed')),
  lead_id uuid,
  call_id uuid,
  assigned_to uuid,
  due_at timestamptz not null default now() + interval '1 day',
  closed_by uuid,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete set null (lead_id),
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete set null (call_id)
);
create index tasks_open_idx on public.tasks (tenant_id, assigned_to, due_at) where status = 'open';
create unique index tasks_once_per_call on public.tasks (call_id, kind) where call_id is not null; -- a repeated job makes no second task

-- "When this happens, call them": adds people to an always-on campaign (kind 'automation'), which holds agent, mission, number and hours.
create table public.automations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  trigger text not null check (trigger in ('before_booking','after_booking','booking_no_show','date_field','stage_reached')),
  config jsonb not null,                           -- AutomationConfig (docs/06)
  campaign_id uuid not null,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete cascade
);
create table public.automation_runs (
  automation_id uuid not null references public.automations(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  subject text not null,                           -- appointment:<id>:<starts_at> or lead:<id>:<date>. One event = one call
  created_at timestamptz not null default now(),
  primary key (automation_id, subject)
);

-- Lookups and actions in the client's own system during a call: order status, dues, a payment link.
create table public.custom_actions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  key text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  description text not null check (length(description) between 5 and 300), -- when the agent should use it
  method text not null default 'GET' check (method in ('GET','POST')),
  url text not null check (url like 'https://%'),
  secret_id uuid references public.secrets(id) on delete set null,
  secret_header text not null default 'Authorization',
  params jsonb not null default '[]'::jsonb,       -- ActionParam[] (docs/06)
  reply_map jsonb not null,                        -- {"order_status":"data.status"}: the ONLY values the agent sees
  changes_data boolean not null default false,     -- true = only after the customer said yes
  enabled boolean not null default true,
  last_error text,
  created_at timestamptz not null default now(),
  unique (tenant_id, key)
);

-- WhatsApp conversations answered by the same agent.
create table public.chats (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  lead_id uuid not null,
  agent_id uuid not null,
  mission text not null,
  state jsonb not null default '{}'::jsonb,        -- TextState without the brain (docs/07 P1-10)
  status text not null default 'agent' check (status in ('agent','human','closed')),
  last_customer_at timestamptz not null default now(), -- free-form replies are allowed for 24 hours after this
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete cascade,
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id)
);
create unique index chats_one_open on public.chats (tenant_id, lead_id) where status <> 'closed';
create table public.chat_messages (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  chat_id uuid not null,
  role text not null check (role in ('agent','customer','person')),
  text text not null,
  provider_message_id text unique,                 -- Meta repeats deliveries
  sent_by uuid,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, chat_id) references public.chats (tenant_id, id) on delete cascade
);
create index chat_messages_chat_idx on public.chat_messages (chat_id, id);
