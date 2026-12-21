-- Change events for the server functions (Firestore triggers).
--
-- Every insert, update or delete of a document table (that changes the
-- document) adds a row to app.doc_events with the document before and after,
-- and who made the change. The `events` Edge Function runs the matching
-- handlers (onDocumentCreated / Updated / Written in functions/index.js) and
-- marks the row processed. Delivery: a pg_net call per event when available,
-- plus a sweep that re-sends anything left unprocessed (see
-- 20261217000600_schedules.sql), so a lost call only delays a handler.

create table if not exists app.doc_events (
  id bigint generated always as identity primary key,
  collection text not null,
  doc_id text not null,
  kind text not null check (kind in ('created', 'updated', 'deleted')),
  before jsonb,
  after jsonb,
  auth_uid text,
  created_at timestamptz not null default now(),
  attempts int not null default 0,
  processed_at timestamptz,
  last_error text
);
create index if not exists doc_events_pending on app.doc_events (id) where processed_at is null;
revoke all on app.doc_events from anon, authenticated;

-- table name -> collection name (service_jobs -> serviceJobs)
create or replace function app.collection_name(t text) returns text
language sql immutable as $$
  select string_agg(case when i = 1 then p else initcap(p) end, '' order by i)
  from unnest(string_to_array(t, '_')) with ordinality x(p, i)
$$;

create or replace function app.record_doc_event() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  k text := case tg_op when 'INSERT' then 'created' when 'UPDATE' then 'updated' else 'deleted' end;
  ev_id bigint;
begin
  if tg_op = 'UPDATE' and old.data = new.data then return null; end if;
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

do $$
declare t text;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'status_log'
             and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'data')
  loop
    execute format('drop trigger if exists doc_events on public.%I', t);
    execute format('create trigger doc_events after insert or update or delete on public.%I for each row execute function app.record_doc_event()', t);
  end loop;
end $$;

-- Claims the next pending events for a worker (skips rows another worker holds).
create or replace function app.claim_doc_events(max_rows int default 20) returns setof app.doc_events
language sql volatile security definer set search_path = public, pg_temp as $$
  update app.doc_events e set attempts = attempts + 1
  where e.id in (select id from app.doc_events
                 where processed_at is null and attempts < 8
                 order by id limit max_rows for update skip locked)
  returning e.*
$$;

create or replace function app.finish_doc_event(event_id bigint, error text default null) returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update app.doc_events set processed_at = case when error is null then now() end, last_error = error where id = event_id
$$;

revoke all on function app.claim_doc_events(int) from public, anon, authenticated;
revoke all on function app.finish_doc_event(bigint, text) from public, anon, authenticated;
grant execute on function app.claim_doc_events(int) to service_role;
grant execute on function app.finish_doc_event(bigint, text) to service_role;
