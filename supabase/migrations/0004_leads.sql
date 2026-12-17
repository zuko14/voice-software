-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0004_leads.sql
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
