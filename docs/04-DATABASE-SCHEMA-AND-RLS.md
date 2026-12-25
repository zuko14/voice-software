# 04: Database schema and RLS

> Read after [03-SYSTEM-ARCHITECTURE.md](03-SYSTEM-ARCHITECTURE.md). The SQL here is the source of truth.
> Every block that starts with `-- file:` is extracted verbatim by `node docs/tools/docs.mjs extract`. Never retype it by hand.
> To change the schema after Phase 0: add a **new** numbered migration block here, run the extractor, run `node --test "test/db/**/*.test.ts"`.

## 1. Rules that hold everywhere

| Rule | Why |
|---|---|
| Every tenant-owned table has `tenant_id uuid not null` and RLS enabled | One missing filter must never leak another client's leads |
| Cross-table references between tenant-owned rows use composite FKs `(tenant_id, x_id)` | A bug cannot attach tenant A's lead to tenant B's campaign |
| Client money is `bigint` paise, credits are `int`, and our own cost is `numeric(14,4)` paise. Never floats | Rounding drift. One spoken word costs a fraction of a paisa, and 10,000 of them must still add up to the invoice |
| What we pay providers is visible to the platform **owner** only. No client-readable table or API reply has a cost, a margin, a token count or a provider price | Clients buy credits. Our costs are our business (§3.8) |
| Phones are E.164 (`+919876543210`) in every table | The prototype stored `09876543210`; `src/lib/phone.ts` converts at the edge |
| Timestamps are `timestamptz` in UTC; calling windows are evaluated in the campaign's IANA timezone | |
| States are `text` + `check`, not Postgres enums | Adding a value is a one-line migration |
| Dial permission is decided by **one** SQL function, `app.dial_block_reason` | Compliance cannot be bypassed by a new code path |
| Provider credentials live only in `secrets` (AES-256-GCM ciphertext, RLS on, **no policies**) | Browser sessions can never read them |

**Who connects as what**

| Caller | Role | RLS |
|---|---|---|
| Browser | never queries tables; only Supabase Auth and Realtime. **The project's Data API (PostgREST) is switched off** (P0-14), because RLS lets any member read all leads of their tenant and a telecaller could otherwise download the list with their own token | n/a |
| `web` service, tenant-facing routes | `authenticated` through `withTenant()` (`set local role` + JWT claims in a transaction) | enforced |
| `web` service, `/api/v1/owner/*` | `authenticated` with a platform-admin user | enforced through `app.is_platform_admin()`; money tables need `app.is_platform_owner()` |
| `voice` and `worker` services | `service_role` / table owner | bypassed, so each query must carry `tenant_id` explicitly |

**Writes a user session cannot make.** RLS is strict, so a handler that tries these through `c.db` fails. Two definer functions work inside the tenant transaction: `app.audit` and `app.enqueue_job` (both check the caller's tenant). Everything else in this list uses `deps.db` **after** the role check, with `tenant_id` written out: `tenants` (working hours), `secrets`, `memberships`, `idempotency_keys`, `phone_numbers` routing, `calls`, the human verdict on `call_evaluations`, `chats`, `chat_messages`, and every money function of §3.8 (`app.assign_plan`, `app.grant_credits`, `app.approve_credit_request`, `app.record_costs`, …).

## 2. Entity map

```mermaid
erDiagram
  tenants ||--o{ memberships : has
  tenants ||--|| tenant_limits : allocated
  plans ||--o{ subscriptions : "copied to"
  tenants ||--o| subscriptions : has
  subscriptions ||--o{ credit_ledger : "balance from"
  tenants ||--o{ credit_requests : asks
  tenants ||--o{ revenue_ledger : owes
  calls ||--o{ provider_cost_events : costs
  tenants ||--o{ agents : owns
  agents ||--o{ agent_versions : versions
  agent_versions ||--o{ knowledge_chunks : uses
  tenants ||--o{ leads : owns
  lead_batches ||--o{ ocr_extractions : reads
  lead_batches ||--o{ leads : creates
  campaigns ||--o{ campaign_leads : dials
  campaign_leads ||--o{ calls : attempts
  calls ||--o{ call_turns : contains
  calls ||--o{ tasks : "needs a person"
  automations }o--|| campaigns : feeds
  leads ||--o{ chats : writes
  calls ||--o| call_evaluations : judged
  failure_clusters ||--o{ improvement_proposals : fixes
  improvement_proposals ||--o{ regression_runs : gated
  improvement_proposals ||--o| experiments : canaried
```

(`knowledge_chunks` belongs to an agent through its document; the version pins a `knowledge_revision`, see §4.)

## 3. Migrations

### 3.1 Foundation: tenancy, roles, owner allocation, secrets, audit

```sql
-- file: supabase/migrations/0001_foundation.sql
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
```

### 3.2 Telephony and compliance

```sql
-- file: supabase/migrations/0002_telephony_compliance.sql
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
```

### 3.3 Agents and knowledge

```sql
-- file: supabase/migrations/0003_agents_knowledge.sql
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
```

### 3.4 Leads: photo, CSV and webhook ingestion

```sql
-- file: supabase/migrations/0004_leads.sql
create table public.lead_batches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  source text not null check (source in ('photo','csv','xlsx','webhook','manual')),
  label text not null default '',
  storage_paths text[] not null default '{}',      -- bucket "lead-uploads"
  column_map jsonb,                                -- csv/xlsx: {"phone":"Mobile","name":"Parent"}
  consent_basis text not null default 'none' check (consent_basis in ('none','digital_inquiry','explicit','existing_customer')),
  consent_note text not null default '',           -- where the proof is kept
  status text not null default 'uploaded' check (status in ('uploaded','processing','needs_review','ready','failed')),
  counts jsonb not null default '{}'::jsonb,       -- {"found":0,"accepted":0,"review":0,"duplicate":0,"invalid":0}
  error text,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (tenant_id, id)
);

create table public.leads (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  name text not null default '',
  language text,                                   -- last confirmed language, e.g. te-IN
  attributes jsonb not null default '{}'::jsonb,   -- context merged into the prompt: {"child":"Anu","course":"dance"}
  batch_id uuid,
  consent_basis text not null default 'none' check (consent_basis in ('none','digital_inquiry','explicit','existing_customer')),
  consent_at timestamptz,
  consent_proof text not null default '',
  dnd_status text not null default 'unknown' check (dnd_status in ('unknown','clear','blocked')),
  dnd_checked_at timestamptz,
  stage text not null default 'new' check (stage in ('new','contacted','interested','booked','converted','lost','invalid')),
  stage_at timestamptz not null default now(),     -- stamped by the trigger below; automations read it
  assigned_to uuid,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, phone_e164),
  unique (tenant_id, id),
  foreign key (tenant_id, batch_id) references public.lead_batches (tenant_id, id) on delete set null (batch_id)
);
create or replace function app.stamp_stage() returns trigger language plpgsql set search_path = '' as $$
begin new.stage_at := now(); return new; end $$;
create trigger leads_stage_at before update of stage on public.leads
  for each row when (old.stage is distinct from new.stage) execute function app.stamp_stage();
create index leads_stage_idx on public.leads (tenant_id, stage, created_at desc) where deleted_at is null;
create index leads_name_trgm_idx on public.leads using gin (name gin_trgm_ops);
create trigger leads_touch before update on public.leads for each row execute function app.touch_updated_at();

create table public.ocr_extractions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  batch_id uuid not null,
  image_path text not null,
  row_index int not null,
  raw_text text not null default '',
  phone_candidate text,                            -- digits as read, '?' where unreadable
  phone_e164 text,                                 -- null until valid
  name text not null default '',
  attributes jsonb not null default '{}'::jsonb,
  digit_confidence real[] not null default '{}',
  confidence real not null check (confidence between 0 and 1),
  bbox jsonb,                                      -- {"x":0.1,"y":0.2,"w":0.3,"h":0.04} fractions of the image
  status text not null check (status in ('auto_accepted','needs_review','accepted','rejected','duplicate','invalid')),
  duplicate_of uuid,
  lead_id uuid,
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (batch_id, image_path, row_index),
  foreign key (tenant_id, batch_id) references public.lead_batches (tenant_id, id) on delete cascade,
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete set null (lead_id)
);
create index ocr_review_idx on public.ocr_extractions (tenant_id, batch_id) where status = 'needs_review';

-- Public ingest endpoints: POST /hooks/leads/<token>. Only the hash is stored.
create table public.lead_sources (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  kind text not null check (kind in ('generic','meta_lead_ads','google_ads','website_form')),
  label text not null,
  token_hash text not null unique,                 -- sha256 hex
  secret_id uuid references public.secrets(id) on delete set null, -- app secret for signature checks
  campaign_id uuid,                                -- instant campaign that calls these leads; FK in 0005
  field_map jsonb not null default '{}'::jsonb,
  enabled boolean not null default true,
  last_received_at timestamptz,
  created_at timestamptz not null default now()
);
```

### 3.5 Campaigns, calls, appointments, messages

```sql
-- file: supabase/migrations/0005_campaigns_calls.sql
create table public.campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  kind text not null default 'bulk' check (kind in ('bulk','instant','callbacks','automation')), -- the last three are always on
  mission text not null,                           -- which of the agent's missions this campaign runs (docs/05 §3.1). No default: never guess a job
  purpose text not null default 'promotional' references public.compliance_rules(purpose), -- copied from the mission, never typed in
  brief text not null default '',                  -- the admin's plain-language instruction for this run
  agent_id uuid not null,
  agent_version_id uuid,                           -- null = always the agent's live version at dial time
  phone_number_id uuid not null,
  status text not null default 'draft' check (status in ('draft','scheduled','running','paused','completed','canceled')),
  pause_reason text,                               -- user | credits | provider | compliance | quality | pilot
  priority int not null default 5 check (priority between 1 and 9), -- 9 = first. instant campaigns use 9
  max_concurrent int not null default 5 check (max_concurrent between 1 and 1000),
  timezone text not null default 'Asia/Kolkata',
  window_start time not null default '10:00',
  window_end time not null default '20:00',
  days_of_week int[] not null default '{1,2,3,4,5,6}', -- ISO: 1 = Monday
  blackout_dates date[] not null default '{}',
  pilot_size int check (pilot_size between 1 and 500),             -- call this many people first, then pause and show the result
  max_new_per_day int check (max_new_per_day >= 1),                -- as many new people a day as the team can follow up
  missed_call_template_id uuid,                                    -- message after the first unanswered call; FK below
  retry_policy jsonb not null default '{"max_attempts":4,"no_answer_min":[60,240,1440],"busy_min":[15,60,240],"failed_min":[10,60]}'::jsonb,
  starts_at timestamptz,
  ends_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (window_start < window_end),
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id),
  foreign key (tenant_id, agent_version_id) references public.agent_versions (tenant_id, id),
  foreign key (tenant_id, phone_number_id) references public.phone_numbers (tenant_id, id)
);
create index campaigns_running_idx on public.campaigns (priority desc) where status = 'running';
create trigger campaigns_touch before update on public.campaigns for each row execute function app.touch_updated_at();
alter table public.lead_sources add constraint lead_sources_campaign_fk
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete set null (campaign_id);

-- Dial state machine per lead per campaign. Transitions: docs/05 §6.3.
create table public.campaign_leads (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  campaign_id uuid not null,
  lead_id uuid not null,
  state text not null default 'pending' check (state in
    ('pending','dialing','in_call','retry_wait','callback_wait','done','exhausted','blocked','canceled')),
  block_reason text,
  wave int not null default 1,                     -- batch order: wave 1 is called before wave 2
  context jsonb not null default '{}'::jsonb,      -- why this person, this time: {"booking":"2026-12-20T17:00+05:30"}
  attempts int not null default 0,
  first_attempt_at timestamptz,
  next_attempt_at timestamptz not null default now(),
  last_call_id uuid,
  outcome text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, lead_id),
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete cascade,
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete cascade
);
create index campaign_leads_due_idx on public.campaign_leads (campaign_id, state, wave, next_attempt_at) where state in ('pending','retry_wait','callback_wait');
create index campaign_leads_started_idx on public.campaign_leads (campaign_id, first_attempt_at) where attempts > 0;
create trigger campaign_leads_touch before update on public.campaign_leads for each row execute function app.touch_updated_at();

create table public.calls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  direction text not null check (direction in ('outbound','inbound')),
  campaign_id uuid,
  campaign_lead_id uuid,
  lead_id uuid,
  agent_id uuid not null,
  agent_version_id uuid not null,
  phone_number_id uuid not null,
  telephony_account_id uuid not null references public.telephony_accounts(id),
  mission text not null,                           -- the mission the call started with; switches are in call_turns
  customer_phone text not null,                    -- E.164, or 'anonymous' when the caller hides the number
  provider_request_id text unique,                 -- Plivo request_uuid: the only id we get when we place a call
  provider_call_uuid text unique,                  -- Plivo CallUUID, known from the first callback
  stream_id text,                                  -- Plivo streamId; also the lock that lets one socket own the call
  worker_id text,
  status text not null default 'dialing' check (status in
    ('dialing','ringing','in_progress','transferring','completed','failed','busy','no_answer','canceled')),
  outcome text,                                    -- AgentSpec outcome key, or a system outcome (docs/06 SYSTEM_OUTCOMES)
  ended_by text check (ended_by in ('agent','customer','supervisor','system','provider')),
  answered_by text not null default 'unknown' check (answered_by in ('human','machine','ivr','screening','unknown')),
  language text,
  fields jsonb not null default '{}'::jsonb,
  unsure_fields text[] not null default '{}',      -- the second reading after the call disagreed (docs/05 §6.5)
  intent text,
  interest_score int check (interest_score between 0 and 100),
  sentiment text check (sentiment in ('positive','neutral','negative')),
  summary text,
  next_action text,
  experiment_id uuid,
  arm text check (arm in ('control','candidate')),
  transfer_to_e164 text,
  transfer_reason text,
  recording_path text,                             -- bucket "recordings": <tenant_id>/<call_id>.wav
  error text,
  metrics jsonb not null default '{}'::jsonb,      -- CallMetrics (docs/06)
  duration_sec int,
  billed_sec int,                                  -- whole pulses
  max_seconds int,                                 -- how long this call may last: the limit, or what the remaining credits cover
  reserved_credits int not null default 0 check (reserved_credits >= 0),
  credits_used int,                                -- null until settled
  credits_settled_at timestamptz,
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete set null (campaign_id),
  foreign key (tenant_id, campaign_lead_id) references public.campaign_leads (tenant_id, id) on delete set null (campaign_lead_id),
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete set null (lead_id),
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id),
  foreign key (tenant_id, agent_version_id) references public.agent_versions (tenant_id, id)
);
create index calls_tenant_idx on public.calls (tenant_id, created_at desc);
create index calls_active_idx on public.calls (tenant_id, telephony_account_id)
  where status in ('dialing','ringing','in_progress','transferring');
create index calls_lead_idx on public.calls (lead_id, created_at desc);
create index calls_phone_idx on public.calls (tenant_id, customer_phone, created_at desc);
-- We never dial a person who is already on a call with us, across every campaign of the tenant. Inbound is not limited:
-- a family or an office can ring twice from one number, and hidden numbers all look the same.
create unique index calls_one_active_per_phone on public.calls (tenant_id, customer_phone)
  where direction = 'outbound' and status in ('dialing','ringing','in_progress','transferring');

create table public.call_turns (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  call_id uuid not null,
  seq int not null,
  role text not null check (role in ('agent','customer','system','supervisor')),
  text text not null,
  language text,
  node_id text,
  parts jsonb,                                     -- agent: what was chosen, [{"line":"ask_age"}]
  chunk_ids uuid[] not null default '{}',          -- knowledge used
  interrupted boolean not null default false,
  guardrail_hits text[] not null default '{}',
  latency jsonb,                                   -- TurnLatency (docs/06)
  stt_confidence real,
  started_ms int not null,                         -- ms from call answer
  created_at timestamptz not null default now(),
  unique (call_id, seq),
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete cascade
);

-- web -> voice worker control (hang up, transfer, whisper, monitor). Polled once per second by worker_id.
create table public.call_commands (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  call_id uuid not null,
  command text not null check (command in ('hangup','transfer','whisper','say_line','monitor_start','monitor_stop')),
  args jsonb not null default '{}'::jsonb,
  issued_by uuid not null,
  handled_at timestamptz,
  result text,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete cascade
);
create index call_commands_open_idx on public.call_commands (call_id) where handled_at is null;

create table public.calendars (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null,
  timezone text not null default 'Asia/Kolkata',
  slot_minutes int not null default 30 check (slot_minutes between 5 and 480),
  capacity int not null default 1 check (capacity between 1 and 500),
  weekly_hours jsonb not null default '{}'::jsonb, -- {"1":[["10:00","13:00"],["15:00","21:00"]], ...}
  closed_dates date[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (tenant_id, id)
);

create table public.appointments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  calendar_id uuid not null,
  lead_id uuid,
  call_id uuid,
  starts_at timestamptz not null,
  party_size int not null default 1 check (party_size between 1 and 500),
  status text not null default 'held' check (status in ('held','confirmed','canceled','no_show','completed')),
  hold_expires_at timestamptz,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, calendar_id) references public.calendars (tenant_id, id) on delete cascade,
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete set null (lead_id)
);
create index appointments_slot_idx on public.appointments (calendar_id, starts_at) where status in ('held','confirmed');

create table public.message_templates (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  channel text not null check (channel in ('whatsapp','sms')),
  name text not null,                              -- WhatsApp: approved template name
  language text not null default 'en',
  body text not null,                              -- with {{1}} placeholders
  variables text[] not null default '{}',          -- field keys in placeholder order
  dlt_template_id text,                            -- required for sms
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  check (channel <> 'sms' or dlt_template_id is not null),
  unique (tenant_id, channel, name, language)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  template_id uuid references public.message_templates(id) on delete set null,
  call_id uuid,
  lead_id uuid,
  channel text not null check (channel in ('whatsapp','sms')),
  to_e164 text not null,
  variables jsonb not null default '[]'::jsonb,
  status text not null default 'queued' check (status in ('queued','sent','delivered','read','failed')),
  provider_message_id text unique,
  error text,
  idempotency_key text not null unique,            -- e.g. call:<id>:booking_confirmation
  created_at timestamptz not null default now()
);

create table public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  url text not null check (url like 'https://%'),
  events text[] not null,
  secret_id uuid not null references public.secrets(id),
  enabled boolean not null default true,
  consecutive_failures int not null default 0,
  created_at timestamptz not null default now()
);

create table public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),   -- also the event id the receiver de-duplicates on
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  endpoint_id uuid not null references public.webhook_endpoints(id) on delete cascade,
  event text not null,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','delivered','failed')),
  response_code int,
  response_body text,                              -- first 1 KB, so the admin sees what their system answered
  attempts int not null default 0,
  created_at timestamptz not null default now()
);

alter table public.dnc_registry add constraint dnc_call_fk
  foreign key (source_call_id) references public.calls(id) on delete set null;
alter table public.campaigns add constraint campaigns_missed_template_fk
  foreign key (missed_call_template_id) references public.message_templates(id) on delete set null;

-- Work for people: hot leads, promised callbacks, questions the agent could not answer, complaints.
create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  kind text not null check (kind in ('hot_lead','callback','question','complaint','ticket','check_result')),
  title text not null check (length(title) between 1 and 200),
  detail text not null default '',
  urgent boolean not null default false,
  status text not null default 'open' check (status in ('open','done','dismissed')),
  lead_id uuid,
  call_id uuid,
  assigned_to uuid,
  due_at timestamptz not null default now() + interval '1 day',
  closed_by uuid,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete set null (lead_id),
  foreign key (tenant_id, call_id) references public.calls (tenant_id, id) on delete set null (call_id)
);
create index tasks_open_idx on public.tasks (tenant_id, assigned_to, due_at) where status = 'open';
create unique index tasks_once_per_call on public.tasks (call_id, kind) where call_id is not null; -- a repeated job makes no second task

-- "When this happens, call them": adds people to an always-on campaign (kind 'automation'), which holds agent, mission, number and hours.
create table public.automations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  trigger text not null check (trigger in ('before_booking','after_booking','booking_no_show','date_field','stage_reached')),
  config jsonb not null,                           -- AutomationConfig (docs/06)
  campaign_id uuid not null,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete cascade
);
create table public.automation_runs (
  automation_id uuid not null references public.automations(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  subject text not null,                           -- appointment:<id>:<starts_at> or lead:<id>:<date>. One event = one call
  created_at timestamptz not null default now(),
  primary key (automation_id, subject)
);

-- Lookups and actions in the client's own system during a call: order status, dues, a payment link.
create table public.custom_actions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  key text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  description text not null check (length(description) between 5 and 300), -- when the agent should use it
  method text not null default 'GET' check (method in ('GET','POST')),
  url text not null check (url like 'https://%'),
  secret_id uuid references public.secrets(id) on delete set null,
  secret_header text not null default 'Authorization',
  params jsonb not null default '[]'::jsonb,       -- ActionParam[] (docs/06)
  reply_map jsonb not null,                        -- {"order_status":"data.status"}: the ONLY values the agent sees
  changes_data boolean not null default false,     -- true = only after the customer said yes
  enabled boolean not null default true,
  last_error text,
  created_at timestamptz not null default now(),
  unique (tenant_id, key)
);

-- WhatsApp conversations answered by the same agent.
create table public.chats (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  lead_id uuid not null,
  agent_id uuid not null,
  mission text not null,
  state jsonb not null default '{}'::jsonb,        -- TextState without the brain (docs/07 P1-10)
  status text not null default 'agent' check (status in ('agent','human','closed')),
  last_customer_at timestamptz not null default now(), -- free-form replies are allowed for 24 hours after this
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, lead_id) references public.leads (tenant_id, id) on delete cascade,
  foreign key (tenant_id, agent_id) references public.agents (tenant_id, id)
);
create unique index chats_one_open on public.chats (tenant_id, lead_id) where status <> 'closed';
create table public.chat_messages (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  chat_id uuid not null,
  role text not null check (role in ('agent','customer','person')),
  text text not null,
  provider_message_id text unique,                 -- Meta repeats deliveries
  sent_by uuid,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, chat_id) references public.chats (tenant_id, id) on delete cascade
);
create index chat_messages_chat_idx on public.chat_messages (chat_id, id);
```

### 3.6 Self-improvement

```sql
-- file: supabase/migrations/0006_improvement.sql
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
```

### 3.7 Job queue and worker heartbeats

```sql
-- file: supabase/migrations/0007_queue.sql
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
```

### 3.8 Money: plans, credits, real cost

| Question | Answer |
|---|---|
| What does a call cost a client? | `ceil(connected seconds ÷ pulse_seconds) × credits_per_pulse`. Not answered = 0. Default: 1 credit for each started 30 seconds |
| Which credits go first? | Monthly, then extra. Monthly ones end with the month (up to `rollover_credits_cap` may stay); extra ones never expire |
| Can ten calls at once spend the same credit? | No. `app.reserve_call` holds credits before dialling, under a lock on the client's one subscription row. Short of credits, the call gets a shorter time limit |
| What if a call still runs over? | At most one minute. It becomes a debt in `extra_left`, repaid by the next credits |
| Zero credits? | `app.dial_block_reason` says `no_credits`; campaigns pause with `pause_reason = 'credits'`. Inbound callers are always spoken to ([05 §8.2](05-CORE-ALGORITHMS-AND-PIPELINES.md#82-what-happens-when-credits-run-out)) |
| What is a month? | From `anchor_date`, in the client's time zone. A plan bought on 31 January renews on 28 February and again on 31 March |
| What do we earn? | `app.pnl(from, to)`: revenue − provider cost − shared hosting, per client |

```sql
-- file: supabase/migrations/0008_billing.sql
-- Three kinds of money, never mixed:
--   credits (integers)  = what the client spends. Client-visible: subscriptions, credit_ledger, credit_requests.
--   revenue (paise)     = what the client owes us. Owner only: revenue_ledger.
--   real cost (paise)   = what Plivo, Sarvam, OpenRouter ... charge us. Owner only: provider_cost_events and the tables after it.

-- "support" staff help clients; only "owner" sees prices, margins and bills.
create or replace function app.is_platform_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_admins where user_id = (select auth.uid()) and role = 'owner')
$$;

-- One row. Everything in it may be shown to clients, so nothing internal goes here.
create table public.platform_settings (
  id boolean primary key default true check (id),
  contact_whatsapp text check (contact_whatsapp ~ '^\+[1-9][0-9]{7,14}$'),
  contact_phone text check (contact_phone ~ '^\+[1-9][0-9]{7,14}$'),
  contact_email text,
  payment_note text not null default '',           -- "UPI to ..., then press Request" (typed by the owner)
  low_credit_pct int not null default 15 check (low_credit_pct between 1 and 90),
  credit_packs jsonb not null default '[{"credits":500,"price_paise":150000},{"credits":2000,"price_paise":560000},{"credits":10000,"price_paise":2500000}]'::jsonb,
  updated_at timestamptz not null default now()
);
insert into public.platform_settings default values;

-- What we sell. Owner only: it holds our margin target and notes. A client sees the copy of what it bought, in subscriptions.
create table public.plans (
  id uuid primary key default gen_random_uuid(),
  key text not null unique check (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  name text not null check (length(name) between 2 and 60),
  monthly_price_paise bigint not null check (monthly_price_paise >= 0),      -- without GST
  monthly_credits int not null check (monthly_credits >= 0),
  rollover_credits_cap int not null default 0 check (rollover_credits_cap >= 0), -- 0 = unused monthly credits end with the month
  pulse_seconds int not null default 30 check (pulse_seconds in (15,30,60)),
  credits_per_pulse int not null default 1 check (credits_per_pulse between 1 and 100),
  credits_per_ocr_page int not null default 1 check (credits_per_ocr_page >= 0),
  credits_per_whatsapp int not null default 1 check (credits_per_whatsapp >= 0),
  credits_per_sms int not null default 1 check (credits_per_sms >= 0),
  credits_per_chat_reply int not null default 0 check (credits_per_chat_reply >= 0),
  limits jsonb not null default '{}'::jsonb,       -- LimitsPatch (docs/06), copied into tenant_limits
  target_margin_pct int not null default 50 check (target_margin_pct between 0 and 100),
  internal_note text not null default '',
  active boolean not null default true,            -- false = no new clients, existing ones keep it
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger plans_touch before update on public.plans for each row execute function app.touch_updated_at();
insert into public.plans (key, name, monthly_price_paise, monthly_credits, limits) values
 ('starter','Starter', 299900, 1000, '{"max_concurrent_calls":2,"max_daily_calls":300,"max_agents":2,"max_users":3,"max_leads":5000,"features":["campaigns","inbound","ocr"]}'),
 ('growth', 'Growth',  999900, 4000, '{"max_concurrent_calls":10,"inbound_reserved_lines":2,"max_daily_calls":2000,"max_agents":5,"max_users":10,"max_leads":50000,"features":["campaigns","inbound","ocr","whatsapp","sms","webhooks","api_ingest","automations","self_improvement"]}'),
 ('scale',  'Scale',  2999900, 14000,'{"max_concurrent_calls":30,"inbound_reserved_lines":5,"max_daily_calls":10000,"max_agents":20,"max_users":50,"max_leads":300000,"features":["campaigns","inbound","ocr","whatsapp","sms","webhooks","api_ingest","automations","self_improvement","custom_actions","whatsapp_chat"]}'),
 ('custom', 'Custom',       0,    0, '{}');

-- What one client bought, frozen at that moment: changing a plan later never changes a client by surprise.
create table public.subscriptions (
  tenant_id uuid primary key references public.tenants(id) on delete restrict,
  plan_id uuid not null references public.plans(id),
  plan_name text not null,
  overrides jsonb not null default '{}'::jsonb,    -- this client's exceptions to the plan
  status text not null default 'active' check (status in ('active','past_due','ended')),
  monthly_price_paise bigint not null check (monthly_price_paise >= 0),
  monthly_credits int not null check (monthly_credits >= 0),
  rollover_credits_cap int not null check (rollover_credits_cap >= 0),
  pulse_seconds int not null check (pulse_seconds in (15,30,60)),
  credits_per_pulse int not null check (credits_per_pulse between 1 and 100),
  credits_per_ocr_page int not null check (credits_per_ocr_page >= 0),
  credits_per_whatsapp int not null check (credits_per_whatsapp >= 0),
  credits_per_sms int not null check (credits_per_sms >= 0),
  credits_per_chat_reply int not null check (credits_per_chat_reply >= 0),
  anchor_date date not null,                       -- cycle n starts at anchor + n months, so 31 January does not drift to the 28th
  cycle_no int not null default 0,
  cycle_start date not null,
  cycle_end date not null,                         -- first day of the next cycle
  auto_renew boolean not null default true,
  next_plan_id uuid references public.plans(id),   -- takes effect at cycle_end
  next_overrides jsonb not null default '{}'::jsonb,
  -- Balances. Changed only by credit_ledger's trigger (monthly_left, extra_left) and the reservation functions (reserved).
  monthly_left int not null default 0 check (monthly_left >= 0),
  extra_left int not null default 0,               -- below zero = a small debt from calls that ran over; the next credits repay it
  reserved int not null default 0 check (reserved >= 0), -- held by calls in progress
  credit_alert text not null default 'none' check (credit_alert in ('none','low','zero')),
  inbound_zero_mode text not null default 'grace' check (inbound_zero_mode in ('grace','message')), -- owner decides what callers hear at 0
  inbound_grace_credits int not null default 20 check (inbound_grace_credits between 0 and 1000),
  resume_after_credits boolean not null default true, -- campaigns that paused for credits go on by themselves when credits arrive
  updated_at timestamptz not null default now()
);
create trigger subscriptions_touch before update on public.subscriptions for each row execute function app.touch_updated_at();

-- Every credit in or out. Append-only: balances can always be recomputed from it.
create table public.credit_ledger (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  kind text not null check (kind in ('monthly_grant','monthly_expire','topup','adjustment','refund','call','ocr','whatsapp','sms','chat')),
  bucket text not null check (bucket in ('monthly','extra')),
  credits int not null check (credits <> 0),       -- positive = added, negative = used
  ref text not null,                               -- call:<id>, message:<id>, ocr:<batch>:<image>, cycle:<date>, request:<id>, invoice number
  agent_id uuid, campaign_id uuid, mission text, call_id uuid, -- for "usage by"; no foreign keys, history outlives them
  note text not null default '',                   -- the client can read this
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (tenant_id, kind, bucket, ref)            -- charging one thing twice is impossible
);
create index credit_ledger_tenant_idx on public.credit_ledger (tenant_id, created_at desc, id desc);
create trigger credit_ledger_immutable before update or delete on public.credit_ledger for each row execute function app.forbid_change();

create or replace function app.apply_credits() returns trigger language plpgsql security definer set search_path = '' as $$
declare s record; low int; lvl text;
begin
  update public.subscriptions set
    monthly_left = monthly_left + case when new.bucket = 'monthly' then new.credits else 0 end,
    extra_left   = extra_left   + case when new.bucket = 'extra'   then new.credits else 0 end
   where tenant_id = new.tenant_id returning * into s;
  if not found then raise exception 'client has no plan yet' using errcode = 'P0002'; end if;
  select greatest(10, ceil(s.monthly_credits * low_credit_pct / 100.0))::int into low from public.platform_settings;
  lvl := case when s.monthly_left + s.extra_left <= 0 then 'zero' when s.monthly_left + s.extra_left < low then 'low' else 'none' end;
  if lvl <> s.credit_alert then
    update public.subscriptions set credit_alert = lvl where tenant_id = new.tenant_id;
    -- The job reads credit_alert again before it tells anybody: during a renewal the balance touches 0 for a moment.
    if lvl = 'zero' or (lvl = 'low' and s.credit_alert = 'none') then
      perform app.enqueue_job('credits.alert', jsonb_build_object('level', lvl), new.tenant_id, new.tenant_id || ':' || lvl);
    end if;
  end if;
  return new;
end $$;
create trigger credit_ledger_apply after insert on public.credit_ledger for each row execute function app.apply_credits();

-- "Request extra credits". One open request per client, so a second press is an edit, not a second request.
create table public.credit_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  requested_by uuid,
  credits int check (credits > 0),                 -- null = "please contact me"
  note text not null default '' check (length(note) <= 500),
  resume_campaigns boolean not null default true,
  status text not null default 'open' check (status in ('open','approved','declined','canceled')),
  granted_credits int,
  reply text not null default '',                  -- the owner's words to the client
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index credit_requests_one_open on public.credit_requests (tenant_id) where status = 'open';

-- What clients owe and paid, without GST in amount_paise. A cancelled row stays visible but does not count.
create table public.revenue_ledger (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  kind text not null check (kind in ('subscription','topup','adjustment','refund')),
  amount_paise bigint not null check (amount_paise <> 0),
  gst_paise bigint not null default 0,
  ref text not null,
  on_date date not null,                           -- the day it counts for: cycle start, or the day of the top-up
  invoice_no text,
  payment_ref text,                                -- UTR, cheque or gateway id
  paid_at timestamptz,
  canceled_at timestamptz,
  note text not null default '',
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (tenant_id, kind, ref)
);
create index revenue_ledger_date_idx on public.revenue_ledger (on_date, tenant_id);
create or replace function app.guard_revenue() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' or (to_jsonb(new) - '{invoice_no,payment_ref,paid_at,canceled_at,note}'::text[])
      is distinct from (to_jsonb(old) - '{invoice_no,payment_ref,paid_at,canceled_at,note}'::text[]) then
    raise exception 'revenue_ledger is append-only: correct it with a new row';
  end if;
  return new;
end $$;
create trigger revenue_ledger_guard before update or delete on public.revenue_ledger for each row execute function app.guard_revenue();

-- ---------- real cost (owner only) ----------
create table public.fx_rates (
  day date primary key,
  usd_inr numeric(10,4) not null check (usd_inr between 40 and 400),
  source text not null default 'typed by the owner',
  created_at timestamptz not null default now()
);
insert into public.fx_rates (day, usd_inr, source) values ('2026-12-01', 92, 'placeholder: type your bank or card rate in Owner > Costs (docs/DECISIONS.md V-31)');

-- List prices, for providers that do not report a price per request. New price = new row, so old costs stay right.
create table public.provider_rates (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  service text not null check (service in ('telephony','number','stt','tts','llm','embedding','message')),
  item text not null,                              -- model id, series or template category
  unit text not null check (unit in ('minute','second','1k_chars','month','message','1m_tokens_in','1m_tokens_cached','1m_tokens_out')),
  price_paise numeric(14,6) check (price_paise >= 0),
  price_usd_micros bigint check (price_usd_micros >= 0),
  effective_from date not null default '2026-12-01',
  source_note text not null,
  created_at timestamptz not null default now(),
  check ((price_paise is null) <> (price_usd_micros is null)),
  unique (provider, service, item, unit, effective_from)
);
insert into public.provider_rates (provider, service, item, unit, price_paise, price_usd_micros, source_note) values
 ('plivo','telephony','voice_in_out','minute',38,null,'plivo.com/voice/pricing/in: Rs 0.38 a minute, 30 s pulse, both directions'),
 ('plivo','number','landline','month',20000,null,'plivo.com/virtual-phone-numbers/pricing/in: Rs 200 a month'),
 ('sarvam','stt','saaras:v4','minute',49,null,'docs.sarvam.ai pricing, Starter, without GST, per second'),
 ('sarvam','tts','bulbul:v4-flash','1k_chars',200,null,'docs.sarvam.ai pricing, Starter, without GST'),
 ('sarvam','tts','bulbul:v3','1k_chars',300,null,'docs.sarvam.ai pricing, Starter, without GST'),
 ('deepgram','stt','flux-general-en','minute',null,6500,'deepgram.com/pricing, pay as you go'),
 ('deepgram','stt','nova-3','minute',null,5800,'deepgram.com/pricing, pay as you go, multilingual'),
 ('deepgram','tts','aura-2','1k_chars',null,30000,'deepgram.com/pricing, pay as you go');

-- One row for everything a provider charges us for. Written in batches; see app.record_costs.
create table public.provider_cost_events (
  id bigint generated always as identity primary key,
  idempotency_key text not null unique,            -- openrouter:<generation id>, plivo:<call uuid>, stt:<call id>:<n> ... (docs/05 §8.3)
  tenant_id uuid references public.tenants(id) on delete set null, -- null = our own cost (tests, spikes)
  call_id uuid, campaign_id uuid, agent_id uuid,   -- no foreign keys: cost history outlives them
  provider text not null,                          -- plivo, sarvam, deepgram, openrouter, meta
  service text not null check (service in ('telephony','number','stt','tts','llm','embedding','message')),
  purpose text not null check (purpose ~ '^[a-z][a-z0-9_]{1,39}$'), -- CostPurpose (docs/06)
  model text not null default '',
  quantity numeric(16,3) not null default 0,       -- seconds, characters, messages, months
  tokens_in int not null default 0, tokens_cached int not null default 0, tokens_out int not null default 0,
  cost_paise numeric(14,4) not null check (cost_paise >= 0),
  usd_micros bigint,                               -- what the provider said, when it bills in dollars
  usd_inr_rate numeric(10,4),                      -- the rate used for this row, for ever
  source text not null check (source in ('provider_reported','computed','estimated')),
  raw_amount text,                                 -- the provider's own words, e.g. Plivo total_amount "0.3800"
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check ((usd_micros is null) = (usd_inr_rate is null))
);
create index provider_cost_tenant_idx on public.provider_cost_events (tenant_id, occurred_at);
create index provider_cost_provider_idx on public.provider_cost_events (provider, occurred_at);
create index provider_cost_call_idx on public.provider_cost_events (call_id) where call_id is not null;

create table public.monthly_infra_costs (
  id uuid primary key default gen_random_uuid(),
  month date not null check (extract(day from month) = 1),
  vendor text not null,                            -- render, supabase, domain, smtp
  label text not null default '',
  amount_paise bigint not null check (amount_paise >= 0), -- without GST, in rupees as charged
  invoice_ref text not null default '',
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (month, vendor, label)
);

-- The invoice a provider really sent, to compare with our own sum.
create table public.provider_bills (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  period_start date not null,
  period_end date not null,                        -- last day included
  invoice_no text not null,
  amount_paise bigint not null check (amount_paise >= 0), -- without GST
  gst_paise bigint not null default 0,
  our_paise numeric(16,4),                         -- our events for that period, filled by job costs.reconcile
  status text not null default 'open' check (status in ('open','matched','mismatch')),
  note text not null default '',
  created_by uuid,
  created_at timestamptz not null default now(),
  check (period_start <= period_end),
  unique (provider, invoice_no)
);

-- Takes CostEvent[] (docs/06). Give either cost_paise (rupee vendors) or usd_micros (dollar vendors).
-- The same key twice never adds cost. A better figure replaces an estimate, never the other way round.
create or replace function app.record_costs(p_events jsonb) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  with e as (
    select distinct on (x.idempotency_key) x.*, coalesce(x.occurred_at, now()) as at
      from jsonb_to_recordset(p_events) as x(idempotency_key text, tenant_id uuid, call_id uuid, campaign_id uuid, agent_id uuid, provider text, service text,
           purpose text, model text, quantity numeric, tokens_in int, tokens_cached int, tokens_out int, cost_paise numeric, usd_micros bigint, source text,
           raw_amount text, occurred_at timestamptz)
     order by x.idempotency_key, (x.source = 'estimated')
  ), priced as (
    select e.*, case when e.usd_micros is not null then coalesce(
        (select f.usd_inr from public.fx_rates f where f.day <= (e.at at time zone 'Asia/Kolkata')::date order by f.day desc limit 1),
        (select f.usd_inr from public.fx_rates f order by f.day limit 1)) end as rate from e
  )
  insert into public.provider_cost_events as c (idempotency_key, tenant_id, call_id, campaign_id, agent_id, provider, service, purpose, model, quantity,
    tokens_in, tokens_cached, tokens_out, cost_paise, usd_micros, usd_inr_rate, source, raw_amount, occurred_at)
  select p.idempotency_key, p.tenant_id, p.call_id, p.campaign_id, p.agent_id, p.provider, p.service, p.purpose, coalesce(p.model, ''), coalesce(p.quantity, 0),
    coalesce(p.tokens_in, 0), coalesce(p.tokens_cached, 0), coalesce(p.tokens_out, 0),
    case when p.usd_micros is not null then round(p.usd_micros * p.rate / 10000.0, 4) else p.cost_paise end, p.usd_micros, p.rate, p.source, p.raw_amount, p.at
  from priced p
  on conflict (idempotency_key) do update set cost_paise = excluded.cost_paise, usd_micros = excluded.usd_micros, usd_inr_rate = excluded.usd_inr_rate,
    quantity = excluded.quantity, tokens_in = excluded.tokens_in, tokens_cached = excluded.tokens_cached, tokens_out = excluded.tokens_out,
    model = excluded.model, source = excluded.source, raw_amount = excluded.raw_amount
    where c.source = 'estimated' and excluded.source <> 'estimated';
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------- credits: grant, reserve, settle ----------
-- Lock order everywhere: the calls row first, then the subscription. One subscription row = one client, so clients never wait for each other.

-- Uses p_credits, monthly first, then extra. False = not enough (p_strict) and nothing was written. Running it twice with one ref charges once.
create or replace function app.consume_credits(p_tenant uuid, p_kind text, p_credits int, p_ref text, p_strict boolean default true,
  p_agent uuid default null, p_campaign uuid default null, p_mission text default null, p_call uuid default null) returns boolean
language plpgsql security definer set search_path = '' as $$
declare s record; from_monthly int;
begin
  if p_credits < 0 then raise exception 'credits must not be negative'; end if;
  select * into s from public.subscriptions where tenant_id = p_tenant for update;
  if not found then return false; end if;
  if p_credits = 0 or exists (select 1 from public.credit_ledger l where l.tenant_id = p_tenant and l.kind = p_kind and l.ref = p_ref) then return true; end if;
  if p_strict and s.monthly_left + s.extra_left - s.reserved < p_credits then return false; end if;
  from_monthly := least(s.monthly_left, p_credits);
  if from_monthly > 0 then
    insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, agent_id, campaign_id, mission, call_id)
    values (p_tenant, p_kind, 'monthly', -from_monthly, p_ref, p_agent, p_campaign, p_mission, p_call);
  end if;
  if p_credits > from_monthly then
    insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, agent_id, campaign_id, mission, call_id)
    values (p_tenant, p_kind, 'extra', from_monthly - p_credits, p_ref, p_agent, p_campaign, p_mission, p_call);
  end if;
  return true;
end $$;

-- Holds credits for a call before it is dialled or answered, so ten calls at once cannot spend the same credit.
-- Returns how many seconds the call may last, or null = no credits. Call it again with a longer p_seconds to extend (transfer to a person).
create or replace function app.reserve_call(p_call uuid, p_seconds int default null) returns int
language plpgsql security definer set search_path = '' as $$
declare c record; s record; want int; need int; free int; got int; secs int;
begin
  select * into c from public.calls where id = p_call for update;
  if c.id is null or c.credits_settled_at is not null then return null; end if;
  select * into s from public.subscriptions where tenant_id = c.tenant_id for update;
  if s.tenant_id is null then return null; end if;
  want := coalesce(p_seconds, (select max_call_seconds from public.tenant_limits where tenant_id = c.tenant_id));
  need := ceil(want / s.pulse_seconds::numeric)::int * s.credits_per_pulse - c.reserved_credits;
  free := s.monthly_left + s.extra_left - s.reserved
          + case when c.direction = 'inbound' and s.inbound_zero_mode = 'grace' then s.inbound_grace_credits else 0 end;
  got := greatest(0, least(need, free));
  if c.reserved_credits + got <= 0 then return null; end if;
  -- Never under 60 s: a shorter call is useless. The last credits may therefore run over by one minute at most; that becomes a small debt.
  secs := least(want, greatest(60, (c.reserved_credits + got) / s.credits_per_pulse * s.pulse_seconds));
  update public.subscriptions set reserved = reserved + got where tenant_id = c.tenant_id;
  update public.calls set reserved_credits = reserved_credits + got, max_seconds = secs where id = p_call;
  return secs;
end $$;

-- Ends the reservation and charges the real length. 0 seconds = not answered = free. Returns the credits charged; the second run returns 0.
create or replace function app.settle_call(p_call uuid, p_seconds int) returns int
language plpgsql security definer set search_path = '' as $$
declare c record; s record; pulses int; used int;
begin
  select * into c from public.calls where id = p_call for update;
  if c.id is null or c.credits_settled_at is not null then return 0; end if;
  select * into s from public.subscriptions where tenant_id = c.tenant_id for update;
  if s.tenant_id is null then update public.calls set credits_settled_at = now() where id = p_call; return 0; end if;
  pulses := ceil(greatest(p_seconds, 0) / s.pulse_seconds::numeric)::int;
  used := pulses * s.credits_per_pulse;
  update public.subscriptions set reserved = greatest(0, reserved - c.reserved_credits) where tenant_id = c.tenant_id;
  update public.calls set reserved_credits = 0, credits_used = used, billed_sec = pulses * s.pulse_seconds, credits_settled_at = now() where id = p_call;
  perform app.consume_credits(c.tenant_id, 'call', used, 'call:' || p_call, false, c.agent_id, c.campaign_id, c.mission, p_call);
  return used;
end $$;

-- However a call ends (hang-up, crash, reaper), its reservation is never forgotten. Unanswered: free at once. Answered: keep only what it
-- can still cost, and let job calls.bill settle with the operator's own duration.
create or replace function app.on_call_end() returns trigger language plpgsql security definer set search_path = '' as $$
declare s record; secs int; keep int;
begin
  if new.answered_at is null then perform app.settle_call(new.id, 0); return new; end if;
  select * into s from public.subscriptions where tenant_id = new.tenant_id for update;
  if found and new.reserved_credits > 0 and new.credits_settled_at is null then
    secs := greatest(0, coalesce(new.duration_sec, ceil(extract(epoch from coalesce(new.ended_at, now()) - new.answered_at))::int));
    keep := least(new.reserved_credits, (ceil(secs / s.pulse_seconds::numeric)::int + 1) * s.credits_per_pulse);
    update public.subscriptions set reserved = greatest(0, reserved - (new.reserved_credits - keep)) where tenant_id = new.tenant_id;
    update public.calls set reserved_credits = keep where id = new.id;
  end if;
  -- Also for a call that is free for the client (the "lines busy" message): we still pay the operator for it.
  perform app.enqueue_job('calls.bill', jsonb_build_object('call_id', new.id), new.tenant_id, new.id::text, now() + interval '30 seconds');
  return new;
end $$;
create trigger calls_release_credits after update of status on public.calls for each row
  when (old.status in ('dialing','ringing','in_progress','transferring') and new.status in ('completed','failed','busy','no_answer','canceled'))
  execute function app.on_call_end();

-- Adds bought credits and the money for them. False = this reference was already used (a double click).
create or replace function app.grant_credits(p_tenant uuid, p_kind text, p_credits int, p_amount_paise bigint, p_ref text, p_by uuid default null,
  p_invoice text default null, p_payment_ref text default null, p_paid boolean default false, p_note text default '', p_gst_paise bigint default 0) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_kind not in ('topup','adjustment','refund') then raise exception 'unknown kind'; end if;
  perform 1 from public.subscriptions where tenant_id = p_tenant for update;
  if exists (select 1 from public.credit_ledger where tenant_id = p_tenant and kind = p_kind and ref = p_ref)
     or exists (select 1 from public.revenue_ledger where tenant_id = p_tenant and kind = p_kind and ref = p_ref) then return false; end if;
  if p_credits <> 0 then
    insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, note, created_by) values (p_tenant, p_kind, 'extra', p_credits, p_ref, p_note, p_by);
  end if;
  if p_amount_paise <> 0 then
    insert into public.revenue_ledger (tenant_id, kind, amount_paise, gst_paise, ref, on_date, invoice_no, payment_ref, paid_at, created_by)
    values (p_tenant, p_kind, p_amount_paise, p_gst_paise, p_ref, (now() at time zone 'Asia/Kolkata')::date, p_invoice, p_payment_ref, case when p_paid then now() end, p_by);
  end if;
  return true;
end $$;

-- The owner's one click. Two clicks, or two owners, give the credits once.
create or replace function app.approve_credit_request(p_request uuid, p_credits int, p_amount_paise bigint, p_by uuid, p_invoice text default null,
  p_payment_ref text default null, p_paid boolean default false, p_reply text default '', p_gst_paise bigint default 0) returns boolean
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  if p_credits <= 0 then raise exception 'credits must be above zero'; end if;
  select * into r from public.credit_requests where id = p_request for update;
  if r.id is null or r.status <> 'open' then return false; end if;
  perform app.grant_credits(r.tenant_id, 'topup', p_credits, p_amount_paise, 'request:' || p_request, p_by, p_invoice, p_payment_ref, p_paid, 'Extra credits', p_gst_paise);
  update public.credit_requests set status = 'approved', granted_credits = p_credits, reply = p_reply, decided_by = p_by, decided_at = now() where id = p_request;
  return true;
end $$;

-- Campaigns that stopped because credits ran out go on. Run it in its own transaction, after the credits are committed.
create or replace function app.resume_credit_paused(p_tenant uuid, p_days int default 7) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if not exists (select 1 from public.subscriptions where tenant_id = p_tenant and monthly_left + extra_left > 0) then return 0; end if;
  update public.campaigns set status = 'running', pause_reason = null
   where tenant_id = p_tenant and status = 'paused' and pause_reason = 'credits' and updated_at > now() - make_interval(days => p_days);
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------- plans and months ----------
-- Copies a plan, with this client's exceptions, into its subscription and limits. Internal.
create or replace function app.copy_plan(p_tenant uuid, p_plan uuid, p_overrides jsonb, p_today date) returns void
language plpgsql security definer set search_path = '' as $$
declare p public.plans; o jsonb := coalesce(p_overrides, '{}'::jsonb); l public.tenant_limits;
begin
  select * into p from public.plans where id = p_plan;
  if p.id is null then raise exception 'plan not found' using errcode = 'P0002'; end if;
  p := jsonb_populate_record(p, o - '{id,key,name,limits,active,created_at,updated_at}'::text[]);
  insert into public.subscriptions as s (tenant_id, plan_id, plan_name, overrides, monthly_price_paise, monthly_credits, rollover_credits_cap, pulse_seconds, credits_per_pulse,
    credits_per_ocr_page, credits_per_whatsapp, credits_per_sms, credits_per_chat_reply, anchor_date, cycle_start, cycle_end)
  values (p_tenant, p.id, p.name, o, p.monthly_price_paise, p.monthly_credits, p.rollover_credits_cap, p.pulse_seconds, p.credits_per_pulse,
    p.credits_per_ocr_page, p.credits_per_whatsapp, p.credits_per_sms, p.credits_per_chat_reply, p_today, p_today, p_today)
  on conflict (tenant_id) do update set plan_id = excluded.plan_id, plan_name = excluded.plan_name, overrides = excluded.overrides, monthly_price_paise = excluded.monthly_price_paise,
    monthly_credits = excluded.monthly_credits, rollover_credits_cap = excluded.rollover_credits_cap, pulse_seconds = excluded.pulse_seconds,
    credits_per_pulse = excluded.credits_per_pulse, credits_per_ocr_page = excluded.credits_per_ocr_page, credits_per_whatsapp = excluded.credits_per_whatsapp,
    credits_per_sms = excluded.credits_per_sms, credits_per_chat_reply = excluded.credits_per_chat_reply, next_plan_id = null, next_overrides = '{}'::jsonb;
  select * into l from public.tenant_limits where tenant_id = p_tenant;
  l := jsonb_populate_record(l, (p.limits || coalesce(o -> 'limits', '{}'::jsonb)) - '{tenant_id,updated_at}'::text[]);
  update public.tenant_limits t set max_concurrent_calls = l.max_concurrent_calls, inbound_reserved_lines = l.inbound_reserved_lines, max_daily_calls = l.max_daily_calls,
    max_agents = l.max_agents, max_users = l.max_users, max_leads = l.max_leads, max_call_seconds = l.max_call_seconds, languages = l.languages,
    features = l.features, recording_retention_days = l.recording_retention_days where t.tenant_id = p_tenant;
end $$;

-- Starts cycle p_no: credits in, invoice line written, small debts repaid. Internal; the caller holds the subscription.
create or replace function app.open_cycle(p_tenant uuid, p_anchor date, p_no int) returns void
language plpgsql security definer set search_path = '' as $$
declare s record; starts date := (p_anchor + make_interval(months => p_no))::date; key text;
begin
  update public.subscriptions set status = 'active', anchor_date = p_anchor, cycle_no = p_no, cycle_start = starts,
    cycle_end = (p_anchor + make_interval(months => p_no + 1))::date where tenant_id = p_tenant returning * into s;
  key := 'cycle:' || starts || ':' || (select count(*) + 1 from public.credit_ledger where tenant_id = p_tenant and kind = 'monthly_grant' and ref like 'cycle:' || starts || ':%');
  if s.monthly_credits > 0 then
    insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, note) values (p_tenant, 'monthly_grant', 'monthly', s.monthly_credits, key, s.plan_name);
  end if;
  if s.monthly_price_paise > 0 then
    insert into public.revenue_ledger (tenant_id, kind, amount_paise, ref, on_date, note) values (p_tenant, 'subscription', s.monthly_price_paise, key, starts, s.plan_name);
  end if;
  select * into s from public.subscriptions where tenant_id = p_tenant;
  if s.extra_left < 0 and s.monthly_left > 0 then
    insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, note) values
      (p_tenant, 'adjustment', 'monthly', -least(-s.extra_left, s.monthly_left), 'debt:' || key, 'Calls that ran over last month'),
      (p_tenant, 'adjustment', 'extra',    least(-s.extra_left, s.monthly_left), 'debt:' || key, 'Calls that ran over last month');
  end if;
end $$;

-- p_when: 'now' = a new month starts today; 'next_cycle' = at the next renewal. Returns started | scheduled | unchanged.
create or replace function app.assign_plan(p_tenant uuid, p_plan uuid, p_overrides jsonb default '{}'::jsonb, p_when text default 'now', p_today date default null) returns text
language plpgsql security definer set search_path = '' as $$
declare s record; today date; unpaid boolean; tag text := 'plan:' || gen_random_uuid();
begin
  if not exists (select 1 from public.plans where id = p_plan and active) then raise exception 'plan not available' using errcode = 'P0002'; end if;
  today := coalesce(p_today, (now() at time zone (select timezone from public.tenants where id = p_tenant))::date);
  select * into s from public.subscriptions where tenant_id = p_tenant for update;
  if found and p_when = 'next_cycle' then
    update public.subscriptions set next_plan_id = p_plan, next_overrides = coalesce(p_overrides, '{}'::jsonb) where tenant_id = p_tenant;
    return 'scheduled';
  elsif found then
    if s.plan_id = p_plan and s.cycle_start = today and s.status = 'active' and s.overrides = coalesce(p_overrides, '{}'::jsonb) then return 'unchanged'; end if;
    unpaid := exists (select 1 from public.revenue_ledger r where r.tenant_id = p_tenant and r.kind = 'subscription' and r.on_date = s.cycle_start
                      and r.paid_at is null and r.canceled_at is null);
    if s.monthly_left > 0 then -- paid credits are kept as extra credits; unpaid ones end
      insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, note) values (p_tenant, case when unpaid then 'monthly_expire' else 'adjustment' end, 'monthly', -s.monthly_left, tag, 'Plan changed');
      if not unpaid then insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, note) values (p_tenant, 'adjustment', 'extra', s.monthly_left, tag, 'Kept from the old plan'); end if;
    end if;
    update public.revenue_ledger set canceled_at = now() where tenant_id = p_tenant and kind = 'subscription' and on_date = today and paid_at is null; -- a wrong choice corrected the same day
  end if;
  perform app.copy_plan(p_tenant, p_plan, p_overrides, today);
  perform app.open_cycle(p_tenant, today, 0);
  return 'started';
end $$;

-- Job credits.cycle, hourly. Renews every client whose month is over, in the client's own time zone.
-- A subscription invoice still unpaid when its month ends stops the renewal (past_due): extra credits keep working, monthly ones stop.
create or replace function app.roll_cycles(p_now timestamptz default now()) returns table (tenant_id uuid, result text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare s record; keep int; nxt int; new_status text;
begin
  for s in select b.*, (p_now at time zone t.timezone)::date as today from public.subscriptions b join public.tenants t on t.id = b.tenant_id
            where t.status in ('onboarding','active') and b.status in ('active','past_due') and b.cycle_end <= (p_now at time zone t.timezone)::date
            order by b.tenant_id for update of b skip locked
  loop
    new_status := case when not s.auto_renew then 'ended'
      when exists (select 1 from public.revenue_ledger r where r.tenant_id = s.tenant_id and r.kind = 'subscription' and r.paid_at is null and r.canceled_at is null) then 'past_due'
      else 'active' end;
    keep := case when new_status = 'active' then least(s.monthly_left, s.rollover_credits_cap) else 0 end;
    if s.monthly_left > keep then
      insert into public.credit_ledger (tenant_id, kind, bucket, credits, ref, note) values (s.tenant_id, 'monthly_expire', 'monthly', keep - s.monthly_left, 'cycle_end:' || s.cycle_start, 'End of the month');
    end if;
    if new_status <> 'active' then
      continue when s.status = new_status;
      update public.subscriptions b set status = new_status where b.tenant_id = s.tenant_id;
    else
      if s.next_plan_id is not null then perform app.copy_plan(s.tenant_id, s.next_plan_id, s.next_overrides, s.today); end if;
      if s.status = 'past_due' then perform app.open_cycle(s.tenant_id, s.today, 0); -- paid late: the month starts on the day of payment
      else
        nxt := s.cycle_no + 1; -- after a long outage, open only the month that contains today
        while (s.anchor_date + make_interval(months => nxt + 1))::date <= s.today loop nxt := nxt + 1; end loop;
        perform app.open_cycle(s.tenant_id, s.anchor_date, nxt);
      end if;
    end if;
    tenant_id := s.tenant_id; result := new_status; return next;
  end loop;
end $$;

-- Profit and loss per client for p_from <= day < p_to (days in India). Row with tenant_id null = cost that belongs to no client.
-- Shared hosting is divided by connected seconds.
create or replace function app.pnl(p_from date, p_to date) returns table (tenant_id uuid, subscription_paise bigint, topup_paise bigint, unpaid_paise bigint,
  provider_paise numeric, infra_paise numeric, connected_sec bigint, estimated_paise numeric)
language sql stable security definer set search_path = '' as $$
  with rev as (
    select r.tenant_id, sum(r.amount_paise) filter (where r.kind = 'subscription') as sub, sum(r.amount_paise) filter (where r.kind <> 'subscription') as top,
           sum(r.amount_paise) filter (where r.paid_at is null) as unpaid
      from public.revenue_ledger r where r.canceled_at is null and r.on_date >= p_from and r.on_date < p_to group by 1
  ), cost as (
    select e.tenant_id, sum(e.cost_paise) as paise, sum(e.cost_paise) filter (where e.source = 'estimated') as est from public.provider_cost_events e
     where e.occurred_at >= (p_from::timestamp at time zone 'Asia/Kolkata') and e.occurred_at < (p_to::timestamp at time zone 'Asia/Kolkata') group by 1
  ), talk as (
    select c.tenant_id, sum(c.duration_sec)::bigint as sec from public.calls c where c.duration_sec > 0
       and c.ended_at >= (p_from::timestamp at time zone 'Asia/Kolkata') and c.ended_at < (p_to::timestamp at time zone 'Asia/Kolkata') group by 1
  ), infra as (
    select coalesce(sum(i.amount_paise * (least((i.month + interval '1 month')::date, p_to) - greatest(i.month, p_from))::numeric
             / ((i.month + interval '1 month')::date - i.month)), 0) as paise
      from public.monthly_infra_costs i where i.month < p_to and (i.month + interval '1 month')::date > p_from
  ), total as (select coalesce(sum(sec), 0) as sec from talk),
  ids as (select r.tenant_id from rev r union select c.tenant_id from cost c union select t.tenant_id from talk t union select null::uuid)
  select ids.tenant_id, coalesce(rev.sub, 0)::bigint, coalesce(rev.top, 0)::bigint, coalesce(rev.unpaid, 0)::bigint, coalesce(cost.paise, 0),
         round(case when total.sec > 0 then infra.paise * coalesce(talk.sec, 0) / total.sec when ids.tenant_id is null then infra.paise else 0 end, 4),
         coalesce(talk.sec, 0), coalesce(cost.est, 0)
    from ids cross join infra cross join total left join rev on rev.tenant_id = ids.tenant_id
    left join cost on cost.tenant_id is not distinct from ids.tenant_id left join talk on talk.tenant_id = ids.tenant_id
$$;
```

### 3.9 Dialer functions: one gate, one atomic claim

```sql
-- file: supabase/migrations/0009_dialer.sql
-- THE compliance gate. Returns null when the call is allowed, otherwise a stable reason code (docs/06 BLOCK_REASONS).
-- Used by the campaign claim, by manual "call now", and by the campaign preview screen.
create or replace function app.dial_block_reason(p_tenant uuid, p_lead uuid, p_number uuid, p_purpose text, p_at timestamptz default now())
returns text language plpgsql stable security definer set search_path = '' as $$
declare t record; l record; n record; r record; local_time time; attempts_today int; dnd_clear boolean;
begin
  select te.*, coalesce(su.monthly_left + su.extra_left, 0) as credits into t
    from public.tenants te left join public.subscriptions su on su.tenant_id = te.id where te.id = p_tenant;
  if t.id is null or t.status <> 'active' then return 'tenant_inactive'; end if;
  if t.kyc_status <> 'verified' then return 'kyc_pending'; end if;
  if t.credits <= 0 then return 'no_credits'; end if; -- monthly + extra. Credits held by live calls still count here: claim_dials waits for them

  select * into l from public.leads where tenant_id = p_tenant and id = p_lead;
  if l.id is null or l.deleted_at is not null or l.stage = 'invalid' then return 'lead_invalid'; end if;
  if exists (select 1 from public.dnc_registry d where d.phone_e164 = l.phone_e164 and (d.tenant_id = p_tenant or d.tenant_id is null))
    then return 'dnc'; end if;

  select * into r from public.compliance_rules where purpose = p_purpose;
  if r.purpose is null then return 'purpose_unknown'; end if;
  select * into n from public.phone_numbers where tenant_id = p_tenant and id = p_number and status = 'active';
  if n.id is null then return 'number_unavailable'; end if;
  if not (n.series = any(r.allowed_series)) then return 'number_series_not_allowed'; end if;
  if r.requires_a2p_declaration and n.a2p_declared_at is null then return 'a2p_not_declared'; end if;

  local_time := (p_at at time zone t.timezone)::time;
  if local_time < r.earliest or local_time >= r.latest then return 'outside_legal_hours'; end if;

  dnd_clear := n.carrier_dnd_scrub or (l.dnd_status = 'clear' and l.dnd_checked_at > p_at - make_interval(days => r.dnd_valid_days));
  if l.consent_basis = 'digital_inquiry' and (l.consent_at is null or l.consent_at < p_at - make_interval(days => r.inquiry_valid_days))
     and not (p_purpose = 'promotional' and dnd_clear) then return 'inquiry_expired'; end if; -- an old enquiry is no relationship either
  if p_purpose = 'promotional' then
    if l.dnd_status = 'blocked' and l.consent_basis <> 'explicit' then return 'dnd_registered'; end if;
    -- being a customer is not consent to advertising
    if l.consent_basis in ('none','existing_customer') and not dnd_clear then return 'dnd_unchecked'; end if;
  elsif l.consent_basis = 'none' then
    return 'no_service_relationship';
  end if;

  select count(*) into attempts_today from public.calls c
   where c.tenant_id = p_tenant and c.customer_phone = l.phone_e164 and c.direction = 'outbound' and c.status <> 'failed' -- our fault, not an attempt
     and c.created_at >= (date_trunc('day', p_at at time zone t.timezone) at time zone t.timezone);
  if attempts_today >= r.max_attempts_per_day then return 'daily_attempt_cap'; end if;
  return null;
end $$;

-- Claims up to p_limit dials in one transaction. Safe with many worker processes: a transaction-scoped
-- advisory lock lets one claimer run at a time, so capacity checks cannot race.
-- Fair by construction: when one line becomes free it goes to the client, and inside the client to the campaign, that is
-- using the smallest share of its lines. So ten campaigns with different missions really run side by side.
create or replace function app.claim_dials(p_limit int default 20, p_now timestamptz default now())
returns table (call_id uuid, tenant_id uuid, campaign_id uuid, campaign_lead_id uuid, lead_id uuid, customer_phone text,
               phone_number_id uuid, telephony_account_id uuid, agent_version_id uuid, mission text, max_seconds int)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare c record; reason text; ver uuid; exp record; chosen_arm text; new_call uuid; claimed int := 0; secs int;
begin
  if not pg_try_advisory_xact_lock(4207001) then return; end if;

  update public.telephony_accounts a set
    tokens = least(a.bucket_capacity, a.tokens + greatest(0, extract(epoch from p_now - a.refilled_at)) * a.refill_per_sec),
    refilled_at = greatest(a.refilled_at, p_now);
  update public.campaigns set status = 'running' where status = 'scheduled' and starts_at <= p_now;
  update public.campaigns set status = 'completed' where status = 'running' and ends_at <= p_now;
  update public.campaigns ca set status = 'paused', pause_reason = 'pilot'
   where ca.status = 'running' and ca.pilot_size is not null
     and (select count(*) from public.campaign_leads y where y.campaign_id = ca.id and y.attempts > 0) >= ca.pilot_size
     and not exists (select 1 from public.campaign_leads y where y.campaign_id = ca.id and y.state in ('dialing','in_call'));

  for c in
    with active as materialized (
      select x.tenant_id, x.campaign_id, count(*)::int as n from public.calls x
       where x.status in ('dialing','ringing','in_progress','transferring') group by 1, 2
    ), due as (
      select cl.id as cl_id, cl.lead_id, cl.state, cl.attempts, cl.next_attempt_at, ca.id as campaign_id, ca.tenant_id, ca.agent_id, ca.agent_version_id,
             ca.purpose, ca.mission, ca.priority, ca.pilot_size, ca.max_new_per_day, ca.timezone, ca.phone_number_id, ca.max_concurrent as camp_max,
             pn.telephony_account_id, pn.series, ld.phone_e164, ag.live_version_id, li.max_concurrent_calls as tenant_max, li.inbound_reserved_lines,
             li.max_daily_calls, ta.max_concurrent_calls as acct_max, (ta.series_max ->> pn.series)::int as series_cap,
             (coalesce((select sum(a.n) from active a where a.campaign_id = ca.id), 0)
               + row_number() over (partition by ca.id order by (cl.state = 'callback_wait') desc, (cl.state = 'retry_wait') desc, cl.wave, cl.next_attempt_at))
               / ca.max_concurrent::numeric as camp_load
      from public.campaigns ca
      -- At most p_limit candidates per campaign and kind, read straight from the partial index. A saturated campaign cannot
      -- hide the others, promised callbacks never wait behind a long list, and a finished pilot does not hide its retries.
      cross join lateral (
        (select x.* from public.campaign_leads x where x.campaign_id = ca.id and x.state = 'callback_wait' and x.next_attempt_at <= p_now
          order by x.next_attempt_at limit p_limit)
        union all
        (select x.* from public.campaign_leads x where x.campaign_id = ca.id and x.state = 'retry_wait' and x.next_attempt_at <= p_now
          order by x.wave, x.next_attempt_at limit p_limit)
        union all
        (select x.* from public.campaign_leads x where x.campaign_id = ca.id and x.state = 'pending' and x.next_attempt_at <= p_now
          order by x.wave, x.next_attempt_at limit p_limit)
      ) cl
      join public.agents ag on ag.id = ca.agent_id
      join public.leads ld on ld.id = cl.lead_id
      join public.phone_numbers pn on pn.id = ca.phone_number_id
      join public.telephony_accounts ta on ta.id = pn.telephony_account_id and (ta.paused_until is null or ta.paused_until <= p_now)
      join public.tenant_limits li on li.tenant_id = ca.tenant_id
      where (ca.status = 'running' or (ca.status = 'paused' and ca.pause_reason = 'pilot' and cl.state = 'callback_wait')) -- a promise is kept while the try-out is being judged
        and (ca.starts_at is null or ca.starts_at <= p_now)
        and (p_now at time zone ca.timezone)::time >= ca.window_start and (p_now at time zone ca.timezone)::time < ca.window_end
        and extract(isodow from p_now at time zone ca.timezone)::int = any(ca.days_of_week)
        and not ((p_now at time zone ca.timezone)::date = any(ca.blackout_dates))
    )
    select d.*, (coalesce((select sum(a.n) from active a where a.tenant_id = d.tenant_id), 0)
                 + row_number() over (partition by d.tenant_id order by (d.state = 'callback_wait') desc, d.priority desc, d.camp_load, d.next_attempt_at))
                 / greatest(d.tenant_max, 1)::numeric as tenant_load
    from due d order by tenant_load, d.next_attempt_at
  loop
    exit when claimed >= p_limit;
    continue when (select tokens from public.telephony_accounts where id = c.telephony_account_id) < 1;
    continue when (select count(*) from public.calls x where x.telephony_account_id = c.telephony_account_id
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.acct_max;
    continue when c.series_cap is not null and (select count(*) from public.calls x join public.phone_numbers xn on xn.id = x.phone_number_id
                   where x.telephony_account_id = c.telephony_account_id and xn.series = c.series and x.status in ('dialing','ringing','in_progress','transferring')) >= c.series_cap;
    continue when (select count(*) from public.calls x where x.tenant_id = c.tenant_id
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.tenant_max;
    continue when c.inbound_reserved_lines > 0 and (select count(*) from public.calls x where x.tenant_id = c.tenant_id and x.direction = 'outbound'
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.tenant_max - c.inbound_reserved_lines;
    continue when (select count(*) from public.calls x where x.campaign_id = c.campaign_id
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.camp_max;
    continue when (select count(*) from public.calls x where x.tenant_id = c.tenant_id and x.direction = 'outbound'
                   and x.created_at >= p_now - interval '24 hours') >= c.max_daily_calls;
    continue when c.attempts = 0 and c.pilot_size is not null and (select count(*) from public.campaign_leads y
                   where y.campaign_id = c.campaign_id and y.attempts > 0) >= c.pilot_size;
    continue when c.attempts = 0 and c.max_new_per_day is not null and (select count(*) from public.campaign_leads y where y.campaign_id = c.campaign_id and y.attempts > 0
                   and y.first_attempt_at >= (date_trunc('day', p_now at time zone c.timezone) at time zone c.timezone)) >= c.max_new_per_day;
    continue when exists (select 1 from public.calls x where x.tenant_id = c.tenant_id and x.customer_phone = c.phone_e164
                   and x.status in ('dialing','ringing','in_progress','transferring'));

    reason := app.dial_block_reason(c.tenant_id, c.lead_id, c.phone_number_id, c.purpose, p_now);
    if reason = 'daily_attempt_cap' and c.state = 'callback_wait' then reason := null; end if; -- the person asked for this call
    if reason in ('outside_legal_hours','daily_attempt_cap') then -- temporary: try again later
      update public.campaign_leads set next_attempt_at = p_now + interval '1 hour', block_reason = reason where id = c.cl_id;
      continue;
    elsif reason in ('tenant_inactive','kyc_pending','no_credits','number_unavailable','number_series_not_allowed','a2p_not_declared','purpose_unknown') then
      update public.campaigns set status = 'paused', pause_reason = case when reason = 'no_credits' then 'credits' else 'compliance' end
       where id = c.campaign_id and status = 'running';
      continue;
    elsif reason is not null then -- permanent for this lead
      update public.campaign_leads set state = 'blocked', block_reason = reason where id = c.cl_id;
      continue;
    end if;

    ver := coalesce(c.agent_version_id, c.live_version_id);
    continue when ver is null;
    -- All remaining credits are held by calls in progress: wait for them, do not pause. The lock keeps this true until reserve_call below.
    continue when not exists (select 1 from public.subscriptions u where u.tenant_id = c.tenant_id and u.monthly_left + u.extra_left - u.reserved > 0 for update);
    chosen_arm := null; exp := null;
    if c.agent_version_id is null then
      select * into exp from public.experiments e where e.agent_id = c.agent_id and e.status = 'running';
      if found then -- sticky assignment: one person always meets the same version
        if (('x' || substr(md5(c.lead_id::text || exp.id::text), 1, 8))::bit(32)::bigint & 2147483647) / 2147483648.0 < exp.candidate_share
          then chosen_arm := 'candidate'; ver := exp.candidate_version_id;
          else chosen_arm := 'control';   ver := exp.control_version_id; end if;
      end if;
    end if;

    insert into public.calls (tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, mission,
                              phone_number_id, telephony_account_id, customer_phone, status, experiment_id, arm, created_at)
    values (c.tenant_id, 'outbound', c.campaign_id, c.cl_id, c.lead_id, c.agent_id, ver, c.mission, c.phone_number_id,
            c.telephony_account_id, c.phone_e164, 'dialing', case when chosen_arm is null then null else exp.id end, chosen_arm, p_now)
    returning id into new_call;
    secs := app.reserve_call(new_call);
    update public.campaign_leads set state = 'dialing', attempts = attempts + 1, first_attempt_at = coalesce(first_attempt_at, p_now),
           last_call_id = new_call, block_reason = null where id = c.cl_id;
    update public.telephony_accounts set tokens = tokens - 1 where id = c.telephony_account_id;
    claimed := claimed + 1;

    call_id := new_call; tenant_id := c.tenant_id; campaign_id := c.campaign_id; campaign_lead_id := c.cl_id; lead_id := c.lead_id;
    customer_phone := c.phone_e164; phone_number_id := c.phone_number_id; telephony_account_id := c.telephony_account_id; agent_version_id := ver;
    mission := c.mission; max_seconds := secs;
    return next;
  end loop;
end $$;

-- Puts a person into a campaign. p_restart = a new event (new enquiry, next month's reminder) calls a finished person again;
-- someone who is still waiting or on the phone is never touched.
create or replace function app.add_campaign_lead(p_tenant uuid, p_campaign uuid, p_lead uuid, p_at timestamptz default now(),
  p_wave int default 1, p_context jsonb default '{}'::jsonb, p_restart boolean default false) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.campaign_leads as cl (tenant_id, campaign_id, lead_id, next_attempt_at, wave, context)
  values (p_tenant, p_campaign, p_lead, p_at, p_wave, p_context)
  on conflict (campaign_id, lead_id) do update set state = 'pending', attempts = 0, first_attempt_at = null, outcome = null, block_reason = null,
    next_attempt_at = excluded.next_attempt_at, context = excluded.context
    where p_restart and cl.state in ('done','exhausted','blocked','canceled');
  return found;
end $$;

-- Frees capacity held by calls whose process died. Runs every minute (job calls.reap). A call handed to a person may last
-- two hours and is a success, never a reason to ring the customer again.
create or replace function app.reap_stale_calls(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  with dead as (
    update public.calls c set ended_at = p_now, ended_by = 'system', error = coalesce(c.error, 'reaped: no progress'),
           status = case when c.status = 'transferring' then 'completed' else 'failed' end,
           outcome = coalesce(c.outcome, case when c.status = 'transferring' then 'transferred' else 'error_callback' end)
    from public.tenant_limits li
    where li.tenant_id = c.tenant_id and (
      (c.status in ('dialing','ringing') and c.created_at < p_now - interval '3 minutes') or
      (c.status = 'in_progress' and coalesce(c.answered_at, c.created_at) < p_now - make_interval(secs => li.max_call_seconds + 120)) or
      (c.status = 'transferring' and coalesce(c.answered_at, c.created_at) < p_now - interval '2 hours'))
    returning c.id, c.campaign_lead_id, c.status
  ), freed as (
    update public.campaign_leads cl set next_attempt_at = p_now + interval '10 minutes',
           state = case when dead.status = 'completed' then 'done'
                        when cl.attempts >= coalesce((ca.retry_policy ->> 'max_attempts')::int, 4) then 'exhausted' else 'retry_wait' end
    from dead, public.campaigns ca
    where cl.id = dead.campaign_lead_id and ca.id = cl.campaign_id and cl.state in ('dialing','in_call') returning 1
  )
  select count(*) into n from dead;
  return n;
end $$;

-- Atomic hold for a party of any size. Returns the appointment id, or null when the slot cannot take them all.
create or replace function app.hold_slot(p_tenant uuid, p_calendar uuid, p_starts_at timestamptz, p_lead uuid, p_call uuid,
  p_party int default 1, p_hold_seconds int default 180) returns uuid
language plpgsql security definer set search_path = '' as $$
declare cap int; used int; new_id uuid;
begin
  select capacity into cap from public.calendars where id = p_calendar and tenant_id = p_tenant for update; -- serialises this calendar
  if cap is null then return null; end if;
  update public.appointments set status = 'canceled'
   where calendar_id = p_calendar and starts_at = p_starts_at and status = 'held' and hold_expires_at < now();
  select coalesce(sum(party_size), 0) into used from public.appointments
   where calendar_id = p_calendar and starts_at = p_starts_at and status in ('held','confirmed');
  if used + p_party > cap then return null; end if;
  insert into public.appointments (tenant_id, calendar_id, lead_id, call_id, starts_at, party_size, status, hold_expires_at)
  values (p_tenant, p_calendar, p_lead, p_call, p_starts_at, p_party, 'held', now() + make_interval(secs => p_hold_seconds))
  returning id into new_id;
  return new_id;
end $$;

-- Turns a hold into a booking. False when the hold ran out: the agent must then offer times again, not say "booked".
create or replace function app.confirm_slot(p_tenant uuid, p_appointment uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.appointments set status = 'confirmed', hold_expires_at = null
   where id = p_appointment and tenant_id = p_tenant and (status = 'confirmed' or (status = 'held' and hold_expires_at >= now()));
  return found;
end $$;
```

### 3.10 Row-level security

Generated in one loop so no table can be forgotten. `test/db/rls.test.ts` fails if any `public` table has RLS off.

| Group | Read | Insert / update / delete from a user session |
|---|---|---|
| `admin_write` | any active member | `admin` |
| `supervisor_write` | any active member | `admin`, `supervisor` |
| `read_only` | any active member | nobody (server roles only) |
| owner tables | platform admins | platform admins |
| **money we earn and spend**: `plans`, `revenue_ledger`, `provider_cost_events`, `provider_rates`, `fx_rates`, `monthly_infra_costs`, `provider_bills` | platform role `owner` only. Not `support`, and no client role, ever | `owner` for price lists, rates, hosting costs and bills; nobody for the two ledgers |
| `platform_settings` | any signed-in user (contact details, credit packs) | `owner` |
| `secrets`, `job_queue`, `worker_heartbeats`, `idempotency_keys` | nobody | nobody |

```sql
-- file: supabase/migrations/0010_rls.sql
do $$
declare
  t text;
  admin_write text[] := array['agents','agent_versions','knowledge_documents','knowledge_chunks','lead_sources',
    'calendars','message_templates','webhook_endpoints','improvement_proposals','golden_calls','automations','custom_actions'];
  supervisor_write text[] := array['lead_batches','leads','ocr_extractions','campaigns','campaign_leads','appointments','call_commands','tasks'];
  read_only text[] := array['calls','call_turns','call_evaluations','failure_clusters','regression_runs','experiments',
    'messages','webhook_deliveries','subscriptions','credit_ledger','credit_requests','audit_log','tenant_limits','phone_numbers','automation_runs','chats','chat_messages'];
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('revoke all on public.%I from authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;

  foreach t in array admin_write || supervisor_write || read_only loop
    execute format('grant select on public.%I to authenticated', t);
    execute format('create policy %I on public.%I for select to authenticated using (tenant_id in (select app.my_tenant_ids()) or (select app.is_platform_admin()))', t || '_read', t);
  end loop;
  foreach t in array admin_write loop
    execute format('grant insert, update, delete on public.%I to authenticated', t);
    execute format('create policy %I on public.%I for all to authenticated using (tenant_id in (select app.my_tenant_ids_with(array[''admin'']))) with check (tenant_id in (select app.my_tenant_ids_with(array[''admin''])))', t || '_write', t);
  end loop;
  foreach t in array supervisor_write loop
    execute format('grant insert, update, delete on public.%I to authenticated', t);
    execute format('create policy %I on public.%I for all to authenticated using (tenant_id in (select app.my_tenant_ids_with(array[''admin'',''supervisor'']))) with check (tenant_id in (select app.my_tenant_ids_with(array[''admin'',''supervisor''])))', t || '_write', t);
  end loop;
end $$;

-- Telecallers change only what is assigned to them.
create policy leads_own on public.leads for update to authenticated
  using (assigned_to = (select auth.uid()) and tenant_id in (select app.my_tenant_ids_with(array['telecaller'])))
  with check (assigned_to = (select auth.uid()) and tenant_id in (select app.my_tenant_ids_with(array['telecaller'])));
create policy tasks_own on public.tasks for update to authenticated
  using (assigned_to = (select auth.uid()) and tenant_id in (select app.my_tenant_ids_with(array['telecaller'])))
  with check (assigned_to = (select auth.uid()) and tenant_id in (select app.my_tenant_ids_with(array['telecaller'])));

-- Tenants: members read their own; only platform admins create or change them.
grant select, insert, update on public.tenants to authenticated;
create policy tenants_read on public.tenants for select to authenticated
  using (id in (select app.my_tenant_ids()) or (select app.is_platform_admin()));
create policy tenants_owner on public.tenants for all to authenticated
  using ((select app.is_platform_admin())) with check ((select app.is_platform_admin()));

-- Owner-controlled tables: allocation, numbers, money, regulation, platform-wide DNC.
grant insert, update on public.tenant_limits, public.phone_numbers to authenticated;
create policy tenant_limits_owner on public.tenant_limits for all to authenticated
  using ((select app.is_platform_admin())) with check ((select app.is_platform_admin()));
create policy phone_numbers_owner on public.phone_numbers for all to authenticated
  using ((select app.is_platform_admin())) with check ((select app.is_platform_admin()));
-- Our own money. Clients and support staff get zero rows, whatever they ask.
do $$
declare t text;
begin
  foreach t in array array['plans','revenue_ledger','provider_cost_events','provider_rates','fx_rates','monthly_infra_costs','provider_bills'] loop
    execute format('grant select on public.%I to authenticated', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select app.is_platform_owner()))', t || '_owner_read', t);
  end loop;
  foreach t in array array['plans','provider_rates','fx_rates','monthly_infra_costs','provider_bills','platform_settings'] loop
    execute format('grant insert, update on public.%I to authenticated', t);
    execute format('create policy %I on public.%I for all to authenticated using ((select app.is_platform_owner())) with check ((select app.is_platform_owner()))', t || '_owner_write', t);
  end loop;
end $$;
grant select on public.platform_settings to authenticated;
create policy platform_settings_read on public.platform_settings for select to authenticated using (true);
-- A client asks for credits; only the owner can answer (app.approve_credit_request runs as service_role).
grant insert (tenant_id, requested_by, credits, note, resume_campaigns) on public.credit_requests to authenticated;
create policy credit_requests_ask on public.credit_requests for insert to authenticated
  with check (requested_by = (select auth.uid()) and tenant_id in (select app.my_tenant_ids_with(array['admin','supervisor'])));
grant select, insert, update on public.telephony_accounts, public.support_sessions to authenticated;
create policy telephony_accounts_owner on public.telephony_accounts for all to authenticated
  using ((select app.is_platform_admin())) with check ((select app.is_platform_admin()));
create policy support_sessions_owner on public.support_sessions for all to authenticated
  using ((select app.is_platform_admin())) with check ((select app.is_platform_admin()) and admin_user_id = (select auth.uid()));
grant select, update on public.compliance_rules to authenticated;
create policy compliance_rules_read on public.compliance_rules for select to authenticated using (true);
create policy compliance_rules_owner on public.compliance_rules for update to authenticated
  using ((select app.is_platform_admin())) with check ((select app.is_platform_admin()));
grant select on public.platform_admins to authenticated;
create policy platform_admins_self on public.platform_admins for select to authenticated using (user_id = (select auth.uid()));

-- DNC: members see and add their own tenant's rows; nobody removes a caller's own request from a user session.
grant select, insert on public.dnc_registry to authenticated;
create policy dnc_read on public.dnc_registry for select to authenticated
  using (tenant_id in (select app.my_tenant_ids()) or (select app.is_platform_admin()));
create policy dnc_insert on public.dnc_registry for insert to authenticated
  with check (tenant_id in (select app.my_tenant_ids_with(array['admin','supervisor'])) or (select app.is_platform_admin()));

-- People: you see yourself and your teammates. Membership changes go through the API as service_role.
grant select, update (available_for_transfer) on public.memberships to authenticated;
create policy memberships_read on public.memberships for select to authenticated
  using (tenant_id in (select app.my_tenant_ids()) or (select app.is_platform_admin()));
create policy memberships_self on public.memberships for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, update (full_name, phone_e164) on public.user_profiles to authenticated;
create policy user_profiles_read on public.user_profiles for select to authenticated
  using (user_id = (select auth.uid()) or (select app.is_platform_admin())
    or user_id in (select m.user_id from public.memberships m where m.tenant_id in (select app.my_tenant_ids())));
create policy user_profiles_self on public.user_profiles for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Functions: service-only unless listed.
revoke execute on all functions in schema app from public;
grant execute on all functions in schema app to service_role;
grant execute on function app.is_platform_admin(), app.is_platform_owner(), app.my_tenant_ids(), app.my_tenant_ids_with(text[]) to authenticated;
grant execute on function app.audit(uuid, text, text, jsonb, inet), app.enqueue_job(text, jsonb, uuid, text, timestamptz, int) to authenticated;
```

### 3.11 Storage buckets and Realtime channels

| Channel | Carries | Who may join |
|---|---|---|
| `tenant:<tenant_id>:live` | call states, progress, new follow-ups. **No words spoken by customers** | every member |
| `tenant:<tenant_id>:monitor` | live transcripts | admin, supervisor |
| `call:<tenant_id>:<call_id>:audio` | live sound | admin, supervisor |
| `platform:live` | credit requests, credit alerts, system alerts | the platform `owner` |

Platform staff can join a client's channels only with an open support session.

```sql
-- file: supabase/migrations/0011_storage_realtime.sql
insert into storage.buckets (id, name, public) values
  ('knowledge','knowledge',false), ('lead-uploads','lead-uploads',false), ('recordings','recordings',false), ('tts-cache','tts-cache',false)
on conflict (id) do nothing;
-- No storage.objects policies on purpose: the browser only ever gets short-lived signed URLs from the API.

-- Realtime authorization. Only servers send. Everyone in the tenant gets live status; live WORDS and AUDIO are for admins and
-- supervisors only; platform staff need an open support session.
create policy realtime_tenant_receive on realtime.messages for select to authenticated using (
  realtime.messages.extension = 'broadcast' and (
    (split_part((select realtime.topic()), ':', 1) = 'tenant' and split_part((select realtime.topic()), ':', 3) = 'live'
      and split_part((select realtime.topic()), ':', 2) in (select app.my_tenant_ids()::text))
    or (split_part((select realtime.topic()), ':', 1) in ('tenant','call') -- monitor and audio
      and split_part((select realtime.topic()), ':', 2) in (select app.my_tenant_ids_with(array['admin','supervisor'])::text))
    or (split_part((select realtime.topic()), ':', 1) in ('tenant','call')
      and split_part((select realtime.topic()), ':', 2) in (select s.tenant_id::text from public.support_sessions s
        where s.admin_user_id = (select auth.uid()) and s.ended_at is null and s.expires_at > now()))
    or ((select realtime.topic()) = 'platform:live' and (select app.is_platform_owner()))
  )
);
```

A website import must remember how many pages the client allowed, because the job that reads it runs later and may be run again (P1-06).

```sql
-- file: supabase/migrations/0012_document_max_pages.sql
alter table public.knowledge_documents add column max_pages int check (max_pages between 1 and 30); -- only for kind 'url'
```

Hidden OCR audits track what the two readers originally auto-accepted (`audit_digits`) so audited digit accuracy over the last 200 reviewed audit rows can automatically turn off `ocr_auto_accept` for that tenant if accuracy drops below 99.5% (P3-05, P3-06).

```sql
-- file: supabase/migrations/0013_ocr_audit.sql
alter table public.tenants add column ocr_auto_accept boolean not null default true;
alter table public.ocr_extractions
  add column is_audit boolean not null default false,
  add column audit_digits text;
create index ocr_extractions_audit_idx on public.ocr_extractions (tenant_id, reviewed_at desc, id desc)
  where is_audit = true and reviewed_at is not null;
```

Webhook lead ingest counts invalid/accepted deliveries on `lead_sources.counts` and enforces atomic `external_id` deduplication in `lead_source_events` (P3-07).

```sql
-- file: supabase/migrations/0014_lead_ingest.sql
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
```

Erasing a lead clears the words in its follow-up tasks (`title = '[erased]'` so the 1..200 char check holds, `detail = ''`), and disabling a member unassigns their open tasks so no follow-up sits with a disabled account (P4-13).

```sql
-- file: supabase/migrations/0015_tasks_cleanup.sql
create or replace function app.clear_erased_lead_tasks() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.tasks set title = '[erased]', detail = '' where tenant_id = new.tenant_id and lead_id = new.id;
  return null;
end $$;
create trigger leads_erase_tasks after update of deleted_at on public.leads
  for each row when (old.deleted_at is null and new.deleted_at is not null) execute function app.clear_erased_lead_tasks();

create or replace function app.unassign_disabled_member_tasks() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.tasks set assigned_to = null where tenant_id = new.tenant_id and assigned_to = new.user_id and status = 'open';
  return null;
end $$;
create trigger memberships_disable_tasks after update of disabled_at on public.memberships
  for each row when (old.disabled_at is null and new.disabled_at is not null) execute function app.unassign_disabled_member_tasks();
```

Failure clustering tracks which evaluations have already been clustered (`clustered_at`), records each failure observation per person in `failure_cluster_items` so impact decays accurately over time and one caller calling repeatedly counts as one person, and links reopened clusters back to the resolved cluster that recurred (P6-03).

```sql
-- file: supabase/migrations/0016_cluster_tracking.sql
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
```

Sticky experiment arm preservation when `candidate_share` ramps up (10% → 25% → 50%) so a person who already had a call in the experiment never switches versions (P6-09).

```sql
-- file: supabase/migrations/0017_experiment_sticky.sql
create or replace function app.claim_dials(p_limit int default 20, p_now timestamptz default now())
returns table (call_id uuid, tenant_id uuid, campaign_id uuid, campaign_lead_id uuid, lead_id uuid, customer_phone text,
               phone_number_id uuid, telephony_account_id uuid, agent_version_id uuid, mission text, max_seconds int)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare c record; reason text; ver uuid; exp record; chosen_arm text; new_call uuid; claimed int := 0; secs int;
begin
  if not pg_try_advisory_xact_lock(4207001) then return; end if;

  update public.telephony_accounts a set
    tokens = least(a.bucket_capacity, a.tokens + greatest(0, extract(epoch from p_now - a.refilled_at)) * a.refill_per_sec),
    refilled_at = greatest(a.refilled_at, p_now);
  update public.campaigns set status = 'running' where status = 'scheduled' and starts_at <= p_now;
  update public.campaigns set status = 'completed' where status = 'running' and ends_at <= p_now;
  update public.campaigns ca set status = 'paused', pause_reason = 'pilot'
   where ca.status = 'running' and ca.pilot_size is not null
     and (select count(*) from public.campaign_leads y where y.campaign_id = ca.id and y.attempts > 0) >= ca.pilot_size
     and not exists (select 1 from public.campaign_leads y where y.campaign_id = ca.id and y.state in ('dialing','in_call'));

  for c in
    with active as materialized (
      select x.tenant_id, x.campaign_id, count(*)::int as n from public.calls x
       where x.status in ('dialing','ringing','in_progress','transferring') group by 1, 2
    ), due as (
      select cl.id as cl_id, cl.lead_id, cl.state, cl.attempts, cl.next_attempt_at, ca.id as campaign_id, ca.tenant_id, ca.agent_id, ca.agent_version_id,
             ca.purpose, ca.mission, ca.priority, ca.pilot_size, ca.max_new_per_day, ca.timezone, ca.phone_number_id, ca.max_concurrent as camp_max,
             pn.telephony_account_id, pn.series, ld.phone_e164, ag.live_version_id, li.max_concurrent_calls as tenant_max, li.inbound_reserved_lines,
             li.max_daily_calls, ta.max_concurrent_calls as acct_max, (ta.series_max ->> pn.series)::int as series_cap,
             (coalesce((select sum(a.n) from active a where a.campaign_id = ca.id), 0)
               + row_number() over (partition by ca.id order by (cl.state = 'callback_wait') desc, (cl.state = 'retry_wait') desc, cl.wave, cl.next_attempt_at))
               / ca.max_concurrent::numeric as camp_load
      from public.campaigns ca
      cross join lateral (
        (select x.* from public.campaign_leads x where x.campaign_id = ca.id and x.state = 'callback_wait' and x.next_attempt_at <= p_now
          order by x.next_attempt_at limit p_limit)
        union all
        (select x.* from public.campaign_leads x where x.campaign_id = ca.id and x.state = 'retry_wait' and x.next_attempt_at <= p_now
          order by x.wave, x.next_attempt_at limit p_limit)
        union all
        (select x.* from public.campaign_leads x where x.campaign_id = ca.id and x.state = 'pending' and x.next_attempt_at <= p_now
          order by x.wave, x.next_attempt_at limit p_limit)
      ) cl
      join public.agents ag on ag.id = ca.agent_id
      join public.leads ld on ld.id = cl.lead_id
      join public.phone_numbers pn on pn.id = ca.phone_number_id
      join public.telephony_accounts ta on ta.id = pn.telephony_account_id and (ta.paused_until is null or ta.paused_until <= p_now)
      join public.tenant_limits li on li.tenant_id = ca.tenant_id
      where (ca.status = 'running' or (ca.status = 'paused' and ca.pause_reason = 'pilot' and cl.state = 'callback_wait'))
        and (ca.starts_at is null or ca.starts_at <= p_now)
        and (p_now at time zone ca.timezone)::time >= ca.window_start and (p_now at time zone ca.timezone)::time < ca.window_end
        and extract(isodow from p_now at time zone ca.timezone)::int = any(ca.days_of_week)
        and not ((p_now at time zone ca.timezone)::date = any(ca.blackout_dates))
    )
    select d.*, (coalesce((select sum(a.n) from active a where a.tenant_id = d.tenant_id), 0)
                 + row_number() over (partition by d.tenant_id order by (d.state = 'callback_wait') desc, d.priority desc, d.camp_load, d.next_attempt_at))
                 / greatest(d.tenant_max, 1)::numeric as tenant_load
    from due d order by tenant_load, d.next_attempt_at
  loop
    exit when claimed >= p_limit;
    continue when (select tokens from public.telephony_accounts where id = c.telephony_account_id) < 1;
    continue when (select count(*) from public.calls x where x.telephony_account_id = c.telephony_account_id
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.acct_max;
    continue when c.series_cap is not null and (select count(*) from public.calls x join public.phone_numbers xn on xn.id = x.phone_number_id
                   where x.telephony_account_id = c.telephony_account_id and xn.series = c.series and x.status in ('dialing','ringing','in_progress','transferring')) >= c.series_cap;
    continue when (select count(*) from public.calls x where x.tenant_id = c.tenant_id
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.tenant_max;
    continue when c.inbound_reserved_lines > 0 and (select count(*) from public.calls x where x.tenant_id = c.tenant_id and x.direction = 'outbound'
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.tenant_max - c.inbound_reserved_lines;
    continue when (select count(*) from public.calls x where x.campaign_id = c.campaign_id
                   and x.status in ('dialing','ringing','in_progress','transferring')) >= c.camp_max;
    continue when (select count(*) from public.calls x where x.tenant_id = c.tenant_id and x.direction = 'outbound'
                   and x.created_at >= p_now - interval '24 hours') >= c.max_daily_calls;
    continue when c.attempts = 0 and c.pilot_size is not null and (select count(*) from public.campaign_leads y
                   where y.campaign_id = c.campaign_id and y.attempts > 0) >= c.pilot_size;
    continue when c.attempts = 0 and c.max_new_per_day is not null and (select count(*) from public.campaign_leads y where y.campaign_id = c.campaign_id and y.attempts > 0
                   and y.first_attempt_at >= (date_trunc('day', p_now at time zone c.timezone) at time zone c.timezone)) >= c.max_new_per_day;
    continue when exists (select 1 from public.calls x where x.tenant_id = c.tenant_id and x.customer_phone = c.phone_e164
                   and x.status in ('dialing','ringing','in_progress','transferring'));

    reason := app.dial_block_reason(c.tenant_id, c.lead_id, c.phone_number_id, c.purpose, p_now);
    if reason = 'daily_attempt_cap' and c.state = 'callback_wait' then reason := null; end if;
    if reason in ('outside_legal_hours','daily_attempt_cap') then
      update public.campaign_leads set next_attempt_at = p_now + interval '1 hour', block_reason = reason where id = c.cl_id;
      continue;
    elsif reason in ('tenant_inactive','kyc_pending','no_credits','number_unavailable','number_series_not_allowed','a2p_not_declared','purpose_unknown') then
      update public.campaigns set status = 'paused', pause_reason = case when reason = 'no_credits' then 'credits' else 'compliance' end
       where id = c.campaign_id and status = 'running';
      continue;
    elsif reason is not null then
      update public.campaign_leads set state = 'blocked', block_reason = reason where id = c.cl_id;
      continue;
    end if;

    ver := coalesce(c.agent_version_id, c.live_version_id);
    continue when ver is null;
    continue when not exists (select 1 from public.subscriptions u where u.tenant_id = c.tenant_id and u.monthly_left + u.extra_left - u.reserved > 0 for update);
    chosen_arm := null; exp := null;
    if c.agent_version_id is null then
      select * into exp from public.experiments e where e.agent_id = c.agent_id and e.status = 'running';
      if found then
        select x.arm into chosen_arm
          from public.calls x
         where x.tenant_id = c.tenant_id and x.experiment_id = exp.id and x.lead_id = c.lead_id and x.arm is not null
         order by x.created_at desc
         limit 1;
        if chosen_arm is null then
          if (('x' || substr(md5(c.lead_id::text || exp.id::text), 1, 8))::bit(32)::bigint & 2147483647) / 2147483648.0 < exp.candidate_share
            then chosen_arm := 'candidate';
            else chosen_arm := 'control'; end if;
        end if;
        ver := case when chosen_arm = 'candidate' then exp.candidate_version_id else exp.control_version_id end;
      end if;
    end if;

    insert into public.calls (tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, mission,
                              phone_number_id, telephony_account_id, customer_phone, status, experiment_id, arm, created_at)
    values (c.tenant_id, 'outbound', c.campaign_id, c.cl_id, c.lead_id, c.agent_id, ver, c.mission, c.phone_number_id,
            c.telephony_account_id, c.phone_e164, 'dialing', case when chosen_arm is null then null else exp.id end, chosen_arm, p_now)
    returning id into new_call;
    secs := app.reserve_call(new_call);
    update public.campaign_leads set state = 'dialing', attempts = attempts + 1, first_attempt_at = coalesce(first_attempt_at, p_now),
           last_call_id = new_call, block_reason = null where id = c.cl_id;
    update public.telephony_accounts set tokens = tokens - 1 where id = c.telephony_account_id;
    claimed := claimed + 1;

    call_id := new_call; tenant_id := c.tenant_id; campaign_id := c.campaign_id; campaign_lead_id := c.cl_id; lead_id := c.lead_id;
    customer_phone := c.phone_e164; phone_number_id := c.phone_number_id; telephony_account_id := c.telephony_account_id; agent_version_id := ver;
    mission := c.mission; max_seconds := secs;
    return next;
  end loop;
end $$;

create or replace function app.stop_agent_experiments(
  p_tenant uuid,
  p_agent uuid,
  p_why text,
  p_include_running boolean default false
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null and not app.is_platform_admin() and p_tenant not in (select app.my_tenant_ids_with(array['admin'])) then
    raise exception 'not an admin';
  end if;

  with stopped as (
    update public.experiments
       set status = 'stopped',
           ended_at = now(),
           decision = coalesce(decision, '{}'::jsonb) || jsonb_build_object('watching', false, 'action', 'stopped', 'why', p_why)
     where tenant_id = p_tenant
       and agent_id = p_agent
       and (
         (p_include_running and status = 'running')
         or (status = 'promoted' and ended_at is null)
       )
     returning proposal_id
  )
  update public.improvement_proposals ip
     set status = 'rolled_back',
         decided_at = now()
    from stopped s
   where ip.tenant_id = p_tenant
     and ip.id = s.proposal_id
     and ip.status = 'canary';
end $$;
grant execute on function app.stop_agent_experiments(uuid, uuid, text, boolean) to authenticated, service_role;
```

```sql
-- file: supabase/migrations/0018_alerts.sql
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
```

The dispatcher reads `audit_log` by action and target every tick (provider-pause cutoffs, `campaign.completed` announcements), so that lookup is indexed:

```sql
-- file: supabase/migrations/0019_audit_action_idx.sql
create index audit_log_action_target_idx on public.audit_log (action, target, created_at desc);
```

A message is marked before it leaves us, so a try that died in the middle is never repeated (ADR-070). Browser test calls are counted in the database, because more than one voice instance runs:

```sql
-- file: supabase/migrations/0020_send_once_web_tickets.sql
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
```

## 4. Versioning and "what exactly did the agent know?"

- Publishing creates a new `agent_versions` row, sets `agents.live_version_id`, and never edits an old spec (trigger `agent_versions_freeze`).
- Knowledge changes bump `agents.knowledge_revision`. The voice worker caches an agent's brain under `(agent_version_id, knowledge_revision)`, so an edited fact reaches the **next** call without a republish, and never changes halfway through a live call.
- `call_turns.chunk_ids` records which facts fed each reply, so any sentence can be traced to its source document.

## 5. Retention

| Data | Kept | Job (docs/06 `JobKind`) |
|---|---|---|
| Recordings | `tenant_limits.recording_retention_days` | `retention.sweep` deletes the object and nulls `recording_path` |
| `lead-uploads` images | 30 days after the batch is `ready` | `retention.sweep` |
| `call_turns`, `calls`, `chats`, `chat_messages`, `tasks` | life of the tenant; anonymised on a lead-erasure request | `lead.erase` |
| `job_queue` done / dead | 7 / 30 days | `retention.sweep` |
| `idempotency_keys` | 24 hours | `retention.sweep` |
| `credit_ledger`, `revenue_ledger`, `provider_cost_events`, `provider_bills`, `audit_log` | never deleted. They hold ids and amounts, no names, phones or words | none |

Lead erasure sets `leads.deleted_at`, blanks `name` and `attributes`, deletes recordings, chats and follow-up texts, replaces customer turns with `[erased]`, deletes test calls made from their calls (and the replays of those), takes their name and number out of improvement suggestions, and **keeps** the phone in `dnc_registry` so the person is not called again.

## 6. Test stub

PGlite (Postgres in WebAssembly) runs the migrations in unit tests without Docker. It needs the parts Supabase normally provides:

```sql
-- file: test/helpers/supabase-stub.sql
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth; create schema storage; create schema realtime;
grant usage on schema auth, realtime to authenticated, service_role;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique);
create function auth.uid() returns uuid language sql stable as $$
  select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$; -- empty setting = no user, like Supabase
grant execute on function auth.uid() to authenticated, service_role;
create table storage.buckets (id text primary key, name text, public boolean);
create table realtime.messages (id bigint generated always as identity, extension text, payload jsonb);
alter table realtime.messages enable row level security;
create function realtime.topic() returns text language sql stable as $$ select current_setting('realtime.topic', true) $$;
grant usage on schema public to anon, authenticated, service_role;
```
