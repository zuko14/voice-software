-- IRA voice demo schema. Run once in the Supabase SQL editor.
create extension if not exists pgcrypto;

create table if not exists public.calls (
  id uuid primary key default gen_random_uuid(),
  phone text not null,
  call_sid text unique,
  status text not null default 'queued',      -- queued | ringing | in_progress | completed | failed | busy | no_answer
  outcome text,                               -- visit_booked | callback | not_interested | dnc | error_callback | no_response
  location text,
  child_age text,
  interest text,
  preferred_slot text,
  visit_time text,
  callback_time text,
  team_question text,
  transcript jsonb not null default '[]'::jsonb,
  duration_sec integer,
  llm_input_tokens integer not null default 0,
  llm_output_tokens integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  ended_at timestamptz
);
create index if not exists calls_created_at_idx on public.calls (created_at desc);

create table if not exists public.do_not_call (
  phone text primary key,
  call_id uuid references public.calls(id) on delete set null,
  created_at timestamptz not null default now()
);

-- Only the server (service-role key) touches these tables; no public access.
alter table public.calls enable row level security;
alter table public.do_not_call enable row level security;
