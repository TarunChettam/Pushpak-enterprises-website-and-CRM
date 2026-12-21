-- The one-time copy from Firestore (scripts/migrate) must not set off the
-- change handlers: copying 10,000 tickets would otherwise send every SMS,
-- notification and stock movement again. The copy runs as the database
-- owner with "set app.importing = on"; browsers (anon / authenticated) can
-- never skip the handlers.
create or replace function app.record_doc_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  k text := case tg_op when 'INSERT' then 'created' when 'UPDATE' then 'updated' else 'deleted' end;
  ev_id bigint;
begin
  if tg_op = 'UPDATE' and old.data = new.data then return null; end if;
  if current_setting('app.importing', true) = 'on'
     and coalesce(app.claims() ->> 'role', '') not in ('anon', 'authenticated') then
    return null;
  end if;
  insert into app.doc_events (collection, doc_id, kind, before, after, auth_uid)
  values (app.collection_name(tg_table_name),
          case when tg_op = 'DELETE' then old.id else new.id end,
          k,
          case when tg_op = 'INSERT' then null else old.data end,
          case when tg_op = 'DELETE' then null else new.data end,
          app.uid())
  returning id into ev_id;
  perform pg_notify('doc_events', ev_id::text);
  return null;
end $$;
