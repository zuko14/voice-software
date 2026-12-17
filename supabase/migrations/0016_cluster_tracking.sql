-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0016_cluster_tracking.sql
alter table public.call_evaluations
  add column clustered_at timestamptz;
create index call_evaluations_unclustered_idx
  on public.call_evaluations (tenant_id, created_at)
  where clustered_at is null;

alter table public.failure_clusters
  add column people_count int not null default 0,
  add column has_critical boolean not null default false,
  add column reopened_from_id uuid references public.failure_clusters(id) on delete set null;

create table public.failure_cluster_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  cluster_id uuid not null,
  call_id uuid not null,
  person_key text not null,
  severity int not null check (severity in (1, 3, 10)),
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, cluster_id) references public.failure_clusters (tenant_id, id) on delete cascade,
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete cascade
);
create index failure_cluster_items_cluster_idx on public.failure_cluster_items (cluster_id, occurred_at desc);

alter table public.failure_cluster_items enable row level security;
revoke all on public.failure_cluster_items from anon, authenticated;
grant select on public.failure_cluster_items to authenticated;
grant all on public.failure_cluster_items to service_role;
create policy failure_cluster_items_read on public.failure_cluster_items for select to authenticated
  using (tenant_id in (select app.my_tenant_ids()) or (select app.is_platform_admin()));
