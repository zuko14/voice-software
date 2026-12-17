-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0001_foundation.sql
create extension if not exists pgcrypto;
create extension if not exists vector;
create extension if not exists pg_trgm;

create schema if not exists app;
grant usage on schema app to authenticated, service_role;

create or replace function app.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

-- People who run the platform itself (the "owner panel"). Never a tenant role.
create table public.platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'owner' check (role in ('owner','support')),
  created_at timestamptz not null default now()
);

create table public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 2 and 120),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,48}$'),
  industry text not null default 'other' check (industry in
    ('education','healthcare','restaurant','real_estate','d2c','automotive','home_services','collections','b2b_saas','travel','other')),
  status text not null default 'onboarding' check (status in ('onboarding','active','suspended','closed')),
  timezone text not null default 'Asia/Kolkata',
  default_language text not null default 'en-IN',
  -- Compliance identity. The client is the DLT "Principal Entity"; the platform is its Telemarketer.
  dlt_entity_id text,
  kyc_status text not null default 'pending' check (kyc_status in ('pending','verified','rejected')),
  -- When the team works: due times of follow-ups (docs/05 §6.5) and the first suggestion for a new campaign.
  work_start time not null default '10:00',
  work_end time not null default '19:00',
  work_days int[] not null default '{1,2,3,4,5,6}',   -- ISO days, 1 = Monday
  closed_dates date[] not null default '{}',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (work_start < work_end)
);
create trigger tenants_touch before update on public.tenants for each row execute function app.touch_updated_at();

-- What the platform owner allocates to each client. One row per tenant, created with it; assigning a plan fills it (§3.8),
-- and the owner may then change any single value for this client.
create table public.tenant_limits (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  max_concurrent_calls int not null default 2 check (max_concurrent_calls between 0 and 1000),
  inbound_reserved_lines int not null default 0 check (inbound_reserved_lines >= 0), -- campaigns never use these, so customers who call in get through
  max_daily_calls int not null default 500 check (max_daily_calls >= 0),
  max_agents int not null default 2 check (max_agents >= 0),
  max_users int not null default 3 check (max_users >= 1),
  max_leads int not null default 10000 check (max_leads >= 0),
  max_call_seconds int not null default 300 check (max_call_seconds between 60 and 900),
  languages text[] not null default '{en-IN,te-IN,hi-IN}',
  features text[] not null default '{campaigns,inbound,ocr}',
  recording_retention_days int not null default 90 check (recording_retention_days between 1 and 730),
  updated_at timestamptz not null default now()
);
create trigger tenant_limits_touch before update on public.tenant_limits for each row execute function app.touch_updated_at();

create table public.user_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default '',
  phone_e164 text check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  must_change_password boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.memberships (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('admin','supervisor','telecaller','viewer')),
  disabled_at timestamptz,
  available_for_transfer boolean not null default false, -- telecaller toggles this on the Live screen
  created_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);
create index memberships_user_idx on public.memberships (user_id) where disabled_at is null;

-- Time-limited, reason-required "view as client" access for platform staff.
create table public.support_sessions (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid not null references auth.users(id),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  reason text not null check (length(reason) >= 5),
  expires_at timestamptz not null default now() + interval '30 minutes',
  ended_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.audit_log (
  id bigint generated always as identity primary key,
  tenant_id uuid references public.tenants(id) on delete set null,
  actor_user_id uuid,
  actor_kind text not null default 'user' check (actor_kind in ('user','platform_admin','system','engine')),
  action text not null,            -- e.g. tenant.create, limits.update, campaign.launch, proposal.approve
  target text,                     -- "<table>:<id>"
  detail jsonb not null default '{}'::jsonb,
  ip inet,
  created_at timestamptz not null default now()
);
create index audit_log_tenant_idx on public.audit_log (tenant_id, created_at desc);

-- Safe retries of POST requests (docs/06 §3). Server only. status null = the first request is still running.
create table public.idempotency_keys (
  user_id uuid not null references auth.users(id) on delete cascade,
  route text not null,
  key text not null check (length(key) between 8 and 200),
  body_hash text not null,
  status int,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (user_id, route, key)
);

-- Encrypted provider credentials. RLS on, no policies: only server roles can read.
create table public.secrets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete cascade, -- null = platform-wide
  kind text not null check (kind in ('plivo','whatsapp_cloud','sms_plivo','webhook_signing','lead_source','custom_action')),
  ciphertext text not null,        -- base64(iv[12] || tag[16] || data), AES-256-GCM with ENCRYPTION_KEY
  hint text not null default '',   -- last 4 chars, safe to show
  created_at timestamptz not null default now()
);

create or replace function app.forbid_change() returns trigger language plpgsql as $$
begin raise exception '% is append-only', tg_table_name; end $$;
create trigger audit_log_immutable before delete on public.audit_log for each row execute function app.forbid_change();

create or replace function app.create_limits() returns trigger language plpgsql security definer set search_path = '' as $$
begin insert into public.tenant_limits (tenant_id) values (new.id) on conflict do nothing; return new; end $$;
create trigger tenants_limits after insert on public.tenants for each row execute function app.create_limits();

-- Identity helpers. security definer so policies on memberships do not recurse.
create or replace function app.is_platform_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_admins where user_id = (select auth.uid()))
$$;

create or replace function app.my_tenant_ids() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select m.tenant_id from public.memberships m
  join public.tenants t on t.id = m.tenant_id and t.status <> 'closed'
  where m.user_id = (select auth.uid()) and m.disabled_at is null
$$;

create or replace function app.my_tenant_ids_with(roles text[]) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select m.tenant_id from public.memberships m
  join public.tenants t on t.id = m.tenant_id and t.status not in ('closed','suspended')
  where m.user_id = (select auth.uid()) and m.disabled_at is null and m.role = any(roles)
$$;

-- The only way a user session writes the audit log: it cannot name another person or another client.
create or replace function app.audit(p_tenant uuid, p_action text, p_target text, p_detail jsonb default '{}'::jsonb, p_ip inet default null) returns void
language plpgsql security definer set search_path = '' as $$
declare is_admin boolean := app.is_platform_admin();
begin
  if not is_admin and (p_tenant is null or p_tenant not in (select app.my_tenant_ids())) then raise exception 'not a member' using errcode = '42501'; end if;
  insert into public.audit_log (tenant_id, actor_user_id, actor_kind, action, target, detail, ip)
  values (p_tenant, auth.uid(), case when is_admin then 'platform_admin' else 'user' end, p_action, p_target, p_detail, p_ip);
end $$;
