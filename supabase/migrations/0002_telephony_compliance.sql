-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0002_telephony_compliance.sql
create table public.telephony_accounts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete cascade, -- null = platform-owned, shared by allocation
  provider text not null default 'plivo' check (provider in ('plivo')),
  label text not null,
  auth_id text not null,           -- Plivo Auth ID; the auth token is in secrets and also verifies every signature (docs/06 §5)
  secret_id uuid not null references public.secrets(id),
  max_concurrent_calls int not null default 50 check (max_concurrent_calls between 0 and 5000), -- Plivo India default
  series_max jsonb not null default '{}'::jsonb,  -- 140 and 160 numbers have their own, separate limit: {"140":20,"1600":20}
  -- Token bucket for outbound call creation. Plivo India default: 2 calls a second; we use 1.8.
  bucket_capacity numeric not null default 2 check (bucket_capacity >= 1),
  refill_per_sec numeric not null default 1.8 check (refill_per_sec > 0),
  tokens numeric not null default 2,
  refilled_at timestamptz not null default now(),
  paused_until timestamptz,        -- circuit breaker: set on provider outage, 429 or a concurrency refusal
  amount_currency text check (amount_currency in ('INR','USD')), -- currency of Plivo's total_amount. Null = not confirmed yet (V-25): cost is computed from our rate card
  created_at timestamptz not null default now(),
  unique (provider, auth_id)
);

create table public.phone_numbers (
  id uuid primary key default gen_random_uuid(),
  telephony_account_id uuid not null references public.telephony_accounts(id) on delete restrict,
  tenant_id uuid references public.tenants(id) on delete set null, -- null = in the owner's unallocated pool
  e164 text not null unique check (e164 ~ '^\+[1-9][0-9]{3,14}$'),
  series text not null check (series in ('140','1600','1601','landline','mobile','tollfree')), -- Plivo's "160 series" = our 1600 and 1601
  purpose text not null default 'inbound' check (purpose in ('promotional','service','transactional','inbound')),
  a2p_declared_at date,            -- date the automated-calling declaration for this CLI was filed with the operator
  carrier_dnd_scrub boolean not null default false, -- operator scrubs the DND preference register for this CLI
  inbound_agent_id uuid,           -- FK added in 0003
  transfer_to_e164 text check (transfer_to_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  status text not null default 'active' check (status in ('active','paused','released')),
  health jsonb,                    -- last result of job numbers.health (docs/05 §6.7)
  created_at timestamptz not null default now(),
  unique (tenant_id, id)
);
create index phone_numbers_tenant_idx on public.phone_numbers (tenant_id);

-- Regulation as data. Rules changed twice in 2026; a change must not need a deploy.
create table public.compliance_rules (
  purpose text primary key check (purpose in ('promotional','service','transactional','collections')),
  earliest time not null,
  latest time not null,
  allowed_series text[] not null,
  requires_a2p_declaration boolean not null default true,
  inquiry_valid_days int not null default 7,
  max_attempts_per_day int not null default 3,
  dnd_valid_days int not null default 30,          -- an older "clear" result no longer counts
  source_note text not null,
  updated_at timestamptz not null default now()
);
insert into public.compliance_rules (purpose, earliest, latest, allowed_series, max_attempts_per_day, source_note) values
 ('promotional',  '10:00','21:00','{140}',3,'TCCCPR 2018 Schedule II default-off bands 21:00-10:00; 140 series per TRAI PR 11/2025 and PR 119/2026'),
 ('service',      '09:00','21:00','{1600,1601,landline}',3,'Platform policy window. Confirm 1601 eligibility per sector with the operator'),
 ('transactional','09:00','21:00','{1600,1601,landline}',3,'Platform policy window. Confirm 1601 eligibility per sector with the operator'),
 ('collections',  '08:00','19:00','{1600}',2,'RBI 12 Aug 2022 circular: no recovery calls before 08:00 or after 19:00');

-- tenant_id null = platform-wide block. A null-tenant row wins over everything.
create table public.dnc_registry (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete cascade,
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  reason text not null check (reason in ('caller_request','complaint','admin','import','regulator')),
  source_call_id uuid,
  created_at timestamptz not null default now(),
  unique nulls not distinct (tenant_id, phone_e164)
);
create index dnc_phone_idx on public.dnc_registry (phone_e164);
