-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: test/helpers/supabase-stub.sql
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
