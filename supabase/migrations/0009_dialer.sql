-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0009_dialer.sql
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
