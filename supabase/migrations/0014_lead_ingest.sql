-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0014_lead_ingest.sql
alter table public.lead_sources
  add column counts jsonb not null default '{"found":0,"accepted":0,"duplicate":0,"invalid":0}'::jsonb;

create table public.lead_source_events (
  lead_source_id uuid not null references public.lead_sources(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  external_id text not null,
  status text not null check (status in ('accepted','duplicate','invalid')),
  lead_id uuid,
  created_at timestamptz not null default now(),
  primary key (lead_source_id, external_id)
);

alter table public.lead_source_events enable row level security;
revoke all on public.lead_source_events from anon, authenticated;
grant all on public.lead_source_events to service_role;
