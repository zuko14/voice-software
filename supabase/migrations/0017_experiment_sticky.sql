-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0017_experiment_sticky.sql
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
