-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0019_audit_action_idx.sql
create index audit_log_action_target_idx on public.audit_log (action, target, created_at desc);
