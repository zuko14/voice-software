-- generated from docs/04-DATABASE-SCHEMA-AND-RLS.md: supabase/migrations/0011_storage_realtime.sql
insert into storage.buckets (id, name, public) values
  ('knowledge','knowledge',false), ('lead-uploads','lead-uploads',false), ('recordings','recordings',false), ('tts-cache','tts-cache',false)
on conflict (id) do nothing;
-- No storage.objects policies on purpose: the browser only ever gets short-lived signed URLs from the API.

-- Realtime authorization. Only servers send. Everyone in the tenant gets live status; live WORDS and AUDIO are for admins and
-- supervisors only; platform staff need an open support session.
create policy realtime_tenant_receive on realtime.messages for select to authenticated using (
  realtime.messages.extension = 'broadcast' and (
    (split_part((select realtime.topic()), ':', 1) = 'tenant' and split_part((select realtime.topic()), ':', 3) = 'live'
      and split_part((select realtime.topic()), ':', 2) in (select app.my_tenant_ids()::text))
    or (split_part((select realtime.topic()), ':', 1) in ('tenant','call') -- monitor and audio
      and split_part((select realtime.topic()), ':', 2) in (select app.my_tenant_ids_with(array['admin','supervisor'])::text))
    or (split_part((select realtime.topic()), ':', 1) in ('tenant','call')
      and split_part((select realtime.topic()), ':', 2) in (select s.tenant_id::text from public.support_sessions s
        where s.admin_user_id = (select auth.uid()) and s.ended_at is null and s.expires_at > now()))
    or ((select realtime.topic()) = 'platform:live' and (select app.is_platform_owner()))
  )
);
