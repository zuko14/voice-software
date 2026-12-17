-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0012_document_max_pages.sql
alter table public.knowledge_documents add column max_pages int check (max_pages between 1 and 30); -- only for kind 'url'
