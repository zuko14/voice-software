-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0018_alerts.sql
create table public.alert_states (
  key text primary key,
  severity text not null check (severity in ('warn','page')),
  text text not null,
  started_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  resolved_at timestamptz
);

alter table public.alert_states enable row level security;
revoke all on public.alert_states from anon, authenticated;
grant select on public.alert_states to authenticated;
grant all on public.alert_states to service_role;
create policy alert_states_platform_read on public.alert_states for select to authenticated
  using ((select app.is_platform_admin()));
