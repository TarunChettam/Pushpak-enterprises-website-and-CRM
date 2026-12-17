-- Starts the CRM Edge Functions from the database (Supabase only; skipped on
-- a plain Postgres such as the test database):
--   - after document changes  -> crm-events (runs the trigger handlers)
--   - every minute            -> crm-events (sweep: anything a lost call left)
--   - hourly at :00 UTC (= :30 IST)  -> crm-cron escalationSweep
--   - daily 02:30 UTC (= 08:00 IST)  -> crm-cron documentExpiryCheck
-- Needs two Vault secrets, set once per project (Dashboard > Vault):
--   crm_project_url        https://<project-ref>.supabase.co
--   crm_service_role_key   the project's service_role key

do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_net')
     or not exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    raise notice 'pg_net / pg_cron not available: Edge Function calls not scheduled (test database)';
    return;
  end if;

  create extension if not exists pg_net with schema extensions;
  create extension if not exists pg_cron;

  create or replace function app.call_edge(fn text, body jsonb default '{}'::jsonb) returns void
  language plpgsql security definer set search_path = public, extensions, pg_temp as $f$
  declare base text; key text;
  begin
    select decrypted_secret into base from vault.decrypted_secrets where name = 'crm_project_url';
    select decrypted_secret into key from vault.decrypted_secrets where name = 'crm_service_role_key';
    if base is null or key is null then return; end if;
    perform net.http_post(
      url := rtrim(base, '/') || '/functions/v1/' || fn,
      body := body,
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || key),
      timeout_milliseconds := 60000);
  end $f$;
  revoke all on function app.call_edge(text, jsonb) from public, anon, authenticated;

  create or replace function app.kick_doc_events() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $f$
  begin
    perform app.call_edge('crm-events');
    return null;
  end $f$;

  drop trigger if exists kick on app.doc_events;
  create trigger kick after insert on app.doc_events for each statement execute function app.kick_doc_events();

  perform cron.unschedule(jobname) from cron.job where jobname in ('crm-events-sweep', 'crm-escalation-sweep', 'crm-document-expiry');
  perform cron.schedule('crm-events-sweep', '* * * * *', $j$select app.call_edge('crm-events')$j$);
  perform cron.schedule('crm-escalation-sweep', '0 * * * *', $j$select app.call_edge('crm-cron', '{"name":"escalationSweep"}')$j$);
  perform cron.schedule('crm-document-expiry', '30 2 * * *', $j$select app.call_edge('crm-cron', '{"name":"documentExpiryCheck"}')$j$);
end $outer$;
