-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0007_queue.sql
create table public.job_queue (
  id bigint generated always as identity primary key,
  tenant_id uuid references public.tenants(id) on delete cascade,
  kind text not null,                              -- JobKind (docs/06)
  payload jsonb not null default '{}'::jsonb,
  priority int not null default 5,
  dedupe_key text,
  status text not null default 'queued' check (status in ('queued','running','done','dead')),
  attempts int not null default 0,
  max_attempts int not null default 8,             -- 8 tries span about 20 minutes
  run_at timestamptz not null default now(),
  lease_until timestamptz,
  worker_id text,
  last_error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index job_queue_ready_idx on public.job_queue (priority desc, run_at) where status = 'queued';
create index job_queue_lease_idx on public.job_queue (lease_until) where status = 'running';
create unique index job_queue_dedupe_idx on public.job_queue (kind, dedupe_key) where status in ('queued','running') and dedupe_key is not null;

create table public.worker_heartbeats (
  worker_id text primary key,
  service text not null check (service in ('web','voice','worker')),
  active_calls int not null default 0,
  capacity int not null default 0,
  draining boolean not null default false,
  version text not null default '',
  seen_at timestamptz not null default now()
);

-- Callable from a user session too, but only for the caller's own client.
create or replace function app.enqueue_job(p_kind text, p_payload jsonb, p_tenant uuid default null, p_dedupe text default null,
  p_run_at timestamptz default now(), p_priority int default 5) returns bigint
language plpgsql security definer set search_path = '' as $$
declare new_id bigint;
begin
  if auth.uid() is not null and not app.is_platform_admin() and (p_tenant is null or p_tenant not in (select app.my_tenant_ids())) then
    raise exception 'not a member' using errcode = '42501';
  end if;
  insert into public.job_queue (kind, payload, tenant_id, dedupe_key, run_at, priority)
  values (p_kind, p_payload, p_tenant, p_dedupe, p_run_at, p_priority)
  on conflict (kind, dedupe_key) where status in ('queued','running') and dedupe_key is not null do nothing
  returning id into new_id;
  return new_id;
end $$;

-- Claims ready jobs, and also jobs whose worker died (lease expired).
create or replace function app.claim_jobs(p_worker text, p_limit int, p_lease_seconds int default 120) returns setof public.job_queue
language plpgsql security definer set search_path = '' as $$
begin
  update public.job_queue set status = 'dead', finished_at = now(), last_error = coalesce(last_error, 'worker died on the last attempt')
   where status = 'running' and lease_until < now() and attempts >= max_attempts;
  return query
  update public.job_queue j set status = 'running', attempts = j.attempts + 1, worker_id = p_worker,
         lease_until = now() + make_interval(secs => p_lease_seconds)
  where j.id in (
    select q.id from public.job_queue q
    where (q.status = 'queued' and q.run_at <= now())
       or (q.status = 'running' and q.lease_until < now() and q.attempts < q.max_attempts)
    order by q.priority desc, q.run_at
    limit p_limit for update skip locked)
  returning j.*;
end $$;

create or replace function app.finish_job(p_id bigint, p_worker text) returns boolean
language sql security definer set search_path = '' as $$
  with u as (update public.job_queue set status = 'done', finished_at = now(), lease_until = null
             where id = p_id and worker_id = p_worker and status = 'running' returning 1)
  select exists (select 1 from u)
$$;

-- Exponential backoff with jitter: 10s, 20s, 40s ... capped at 1 hour. Dead after max_attempts.
create or replace function app.fail_job(p_id bigint, p_worker text, p_error text) returns text
language sql security definer set search_path = '' as $$
  update public.job_queue set
    status = case when attempts >= max_attempts then 'dead' else 'queued' end,
    finished_at = case when attempts >= max_attempts then now() end,
    run_at = now() + make_interval(secs => least(3600, 10 * power(2, attempts - 1)) * (0.8 + random() * 0.4)),
    last_error = left(p_error, 2000), lease_until = null
  where id = p_id and worker_id = p_worker and status = 'running'
  returning status
$$;
