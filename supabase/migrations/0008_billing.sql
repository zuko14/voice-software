-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0008_billing.sql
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
