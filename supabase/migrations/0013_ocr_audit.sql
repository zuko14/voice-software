-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0013_ocr_audit.sql
alter table public.tenants add column ocr_auto_accept boolean not null default true;
alter table public.ocr_extractions
  add column is_audit boolean not null default false,
  add column audit_digits text;
create index ocr_extractions_audit_idx on public.ocr_extractions (tenant_id, reviewed_at desc, id desc)
  where is_audit = true and reviewed_at is not null;
