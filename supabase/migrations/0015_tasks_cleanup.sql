-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0015_tasks_cleanup.sql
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
