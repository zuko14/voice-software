-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0010_rls.sql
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
