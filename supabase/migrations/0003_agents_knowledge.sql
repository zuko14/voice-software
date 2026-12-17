-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0003_agents_knowledge.sql
create table public.agents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null check (length(name) between 1 and 60),
  direction text not null default 'both' check (direction in ('outbound','inbound','both')),
  status text not null default 'draft' check (status in ('draft','live','archived')),
  live_version_id uuid,            -- FK below
  knowledge_revision int not null default 0, -- bumped whenever a chunk of this agent changes
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id)
);
create trigger agents_touch before update on public.agents for each row execute function app.touch_updated_at();

-- Immutable once published. Calls reference the exact version that spoke.
create table public.agent_versions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  agent_id uuid not null,
  version int not null,
  status text not null default 'draft' check (status in ('draft','candidate','published','rolled_back')),
  spec jsonb not null,             -- AgentSpec, validated by src/contracts/agent-spec.ts before insert
  spec_hash text not null,
  source text not null default 'human' check (source in ('human','template','engine')),
  parent_version_id uuid references public.agent_versions(id) on delete set null,
  published_at timestamptz,
  published_by uuid,
  created_at timestamptz not null default now(),
  unique (agent_id, version),
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id) on delete cascade
);
alter table public.agents add constraint agents_live_version_fk
  foreign key (tenant_id, live_version_id) references public.agent_versions (tenant_id, id) deferrable initially deferred;
alter table public.phone_numbers add constraint phone_numbers_agent_fk
  foreign key (tenant_id, inbound_agent_id) references public.agents (tenant_id, id);

create or replace function app.freeze_published_version() returns trigger language plpgsql as $$
begin
  if old.status in ('published','rolled_back') and new.spec is distinct from old.spec then
    raise exception 'agent_versions.spec is immutable after publish';
  end if;
  return new;
end $$;
create trigger agent_versions_freeze before update on public.agent_versions for each row execute function app.freeze_published_version();

create table public.knowledge_documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  agent_id uuid not null,
  kind text not null check (kind in ('pdf','url','faq','pricing_table','text','prompt')),
  title text not null,
  source_url text,
  storage_path text,               -- bucket "knowledge": <tenant_id>/<document_id>.<ext>
  content_hash text,
  status text not null default 'pending' check (status in ('pending','processing','review','ready','failed')),
  error text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id) on delete cascade
);
create trigger knowledge_documents_touch before update on public.knowledge_documents for each row execute function app.touch_updated_at();

-- One row = one atomic thing the agent may (or must never) say.
create table public.knowledge_chunks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  agent_id uuid not null,
  document_id uuid,
  class text not null check (class in ('verified','conditional','forbidden')),
  topic text not null,             -- short slug: fees, timings, address, refund
  question text not null default '',
  content text not null,           -- canonical English fact; numbers written as digits
  spoken jsonb not null default '{}'::jsonb,        -- {"te-IN": "...", "hi-IN": "..."} approved spoken wording
  triggers text[] not null default '{}',            -- conditional: phrases that unlock it, in every enabled language
  variants text[] not null default '{}',            -- paraphrased caller questions, native script + romanised
  source_quote text not null default '',            -- exact supporting text from the document
  approved_by uuid,
  approved_at timestamptz,         -- null = invisible to live calls
  embedding vector(1024),          -- baai/bge-m3
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (class <> 'conditional' or cardinality(triggers) > 0),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id) on delete cascade,
  foreign key (tenant_id, document_id) references public.knowledge_documents (tenant_id, id) on delete cascade
);
create index knowledge_chunks_agent_idx on public.knowledge_chunks (tenant_id, agent_id) where approved_at is not null;
create index knowledge_chunks_embedding_idx on public.knowledge_chunks using hnsw (embedding vector_cosine_ops);
create trigger knowledge_chunks_touch before update on public.knowledge_chunks for each row execute function app.touch_updated_at();

create or replace function app.bump_knowledge_revision() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.agents set knowledge_revision = knowledge_revision + 1 where id = coalesce(new.agent_id, old.agent_id);
  return null;
end $$;
create trigger knowledge_chunks_bump after insert or update or delete on public.knowledge_chunks
  for each row execute function app.bump_knowledge_revision();
