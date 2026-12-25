-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0020_send_once_web_tickets.sql
alter table public.messages add column send_started_at timestamptz; -- null = not handed to the provider, or clearly refused by it

create table public.web_call_tickets (
  token_hash text primary key,                    -- a ticket works once
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  created_at timestamptz not null default now(),
  ended_at timestamptz                            -- null = still talking, for at most the longest test call
);
create index web_call_tickets_tenant_idx on public.web_call_tickets (tenant_id) where ended_at is null;

alter table public.web_call_tickets enable row level security;
revoke all on public.web_call_tickets from anon, authenticated;
grant all on public.web_call_tickets to service_role;
