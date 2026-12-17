-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0006_improvement.sql
create table public.call_evaluations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  call_id uuid not null unique,
  agent_version_id uuid not null,
  rubric_version int not null,
  scores jsonb not null,                           -- JudgeScores (docs/06)
  overall int not null check (overall between 0 and 100),
  goal_met boolean not null,
  policy_violations jsonb not null default '[]'::jsonb, -- [{"code":"fee_unasked","turn_seq":7,"severity":"critical"}]
  failures jsonb not null default '[]'::jsonb,     -- [{"type":"rag_gap","turn_seq":9,"evidence":"...","topic":"parking"}]
  judge_model text not null,
  human_verdict text check (human_verdict in ('agree','disagree')),
  human_note text,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete cascade
);
create index call_evaluations_version_idx on public.call_evaluations (tenant_id, agent_version_id, created_at desc);

create table public.failure_clusters (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  agent_id uuid not null,
  mission text not null,
  type text not null check (type in
    ('rag_gap','missed_objection','policy_violation','latency','barge_in','stt_misrecognition','premature_hangup','repetition','language_mismatch','tool_error','goal_drift')),
  topic text not null,
  centroid vector(1024),
  size int not null default 0,
  impact numeric not null default 0,               -- docs/05 §7.3
  sample_call_ids uuid[] not null default '{}',
  status text not null default 'open' check (status in ('open','proposed','resolved','dismissed')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id) on delete cascade
);
create index failure_clusters_open_idx on public.failure_clusters (tenant_id, agent_id, impact desc) where status = 'open';

create table public.improvement_proposals (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  agent_id uuid not null,
  cluster_id uuid,
  kind text not null check (kind in
    ('ask_admin_fact','faq_variant','line_edit','objection_playbook','prompt_patch','stt_keyterm','pronunciation','endpointing_param')),
  title text not null,
  rationale text not null,
  patch jsonb not null,                            -- ProposalPatch (docs/06), applied by src/improve/apply.ts
  base_version_id uuid not null,
  candidate_version_id uuid,
  status text not null default 'draft' check (status in
    ('draft','testing','test_failed','awaiting_approval','canary','promoted','rejected','rolled_back')),
  needs_fact boolean not null default false,       -- true = cannot proceed until an admin supplies the fact
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id) on delete cascade,
  foreign key (tenant_id, cluster_id) references public.failure_clusters (tenant_id, id) on delete set null (cluster_id),
  foreign key (tenant_id, base_version_id) references public.agent_versions (tenant_id, id),
  foreign key (tenant_id, candidate_version_id) references public.agent_versions (tenant_id, id)
);
create trigger improvement_proposals_touch before update on public.improvement_proposals for each row execute function app.touch_updated_at();

create table public.golden_calls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  agent_id uuid not null,
  name text not null,
  source_call_id uuid references public.calls(id) on delete set null,
  mode text not null default 'scripted' check (mode in ('scripted','persona')),
  language text not null,
  script jsonb not null,                           -- GoldenScript (docs/06)
  expectations jsonb not null,                     -- GoldenExpectation[] (docs/06)
  critical boolean not null default false,         -- a single failure blocks promotion
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id) on delete cascade
);

create table public.regression_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  proposal_id uuid,
  base_version_id uuid not null,
  candidate_version_id uuid not null,
  status text not null default 'running' check (status in ('running','passed','failed','error')),
  results jsonb not null default '[]'::jsonb,      -- RegressionResult[] (docs/06)
  verdict jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  foreign key (tenant_id, proposal_id) references public.improvement_proposals (tenant_id, id) on delete cascade
);

create table public.experiments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  agent_id uuid not null,
  proposal_id uuid,
  control_version_id uuid not null,
  candidate_version_id uuid not null,
  status text not null default 'running' check (status in ('running','promoted','rolled_back','stopped')),
  candidate_share numeric not null default 0.10 check (candidate_share between 0 and 0.5),
  control_n int not null default 0,
  control_wins int not null default 0,
  candidate_n int not null default 0,
  candidate_wins int not null default 0,
  decision jsonb,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id) on delete cascade,
  foreign key (tenant_id, control_version_id) references public.agent_versions (tenant_id, id),
  foreign key (tenant_id, candidate_version_id) references public.agent_versions (tenant_id, id),
  foreign key (tenant_id, proposal_id) references public.improvement_proposals (tenant_id, id) on delete set null (proposal_id)
);
create unique index experiments_one_running on public.experiments (agent_id) where status = 'running';
alter table public.calls add constraint calls_experiment_fk
  foreign key (experiment_id) references public.experiments(id) on delete set null;
