-- Sync for the offline Windows app (desktop/). The app keeps a SQLite copy
-- of what its user may read and pulls changes since its last sync:
--   api.doc_changes(collection, since, max_rows)  changed + deleted documents
--   api.doc_ids(collection)                        every id the caller may read now
-- (to drop local copies of documents that moved out of the caller's reach).
-- Uploads use the same api.doc_write / api.doc_batch as the browser, so the
-- same rules and change handlers apply.

create table if not exists app.doc_tombstones (
  collection text not null,           -- 'serviceJobs' or 'serviceJobs/<id>/statusLog'
  id text not null,
  old_data jsonb,
  deleted_at timestamptz not null default now(),
  primary key (collection, id)
);
create index if not exists doc_tombstones_deleted_at on app.doc_tombstones (deleted_at);
revoke all on app.doc_tombstones from anon, authenticated;

create or replace function app.record_tombstone() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'status_log' then
    insert into app.doc_tombstones (collection, id, old_data)
    values (old.parent_collection || '/' || old.parent_id || '/statusLog', old.id, old.data)
    on conflict (collection, id) do update set old_data = excluded.old_data, deleted_at = now();
  else
    insert into app.doc_tombstones (collection, id, old_data)
    values (app.collection_name(tg_table_name), old.id, old.data)
    on conflict (collection, id) do update set old_data = excluded.old_data, deleted_at = now();
  end if;
  return null;
end $$;

do $$
declare t text;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r'
             and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'data')
  loop
    execute format('drop trigger if exists tombstone on public.%I', t);
    execute format('create trigger tombstone after delete on public.%I for each row execute function app.record_tombstone()', t);
    execute format('create index if not exists %I on public.%I (updated_at)', t || '_updated_at', t);
  end loop;
end $$;

-- A document written again after being deleted is no longer a tombstone.
create or replace function app.clear_tombstone() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'status_log' then
    delete from app.doc_tombstones where collection = new.parent_collection || '/' || new.parent_id || '/statusLog' and id = new.id;
  else
    delete from app.doc_tombstones where collection = app.collection_name(tg_table_name) and id = new.id;
  end if;
  return null;
end $$;
do $$
declare t text;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r'
             and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'data')
  loop
    execute format('drop trigger if exists untombstone on public.%I', t);
    execute format('create trigger untombstone after insert on public.%I for each row execute function app.clear_tombstone()', t);
  end loop;
end $$;

-- Was the caller allowed to read this document as it was before deletion?
-- (So a deletion reveals nothing about documents the caller could not see.)
create or replace function app.could_read(collection text, doc_id text, d jsonb) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare parts text[] := string_to_array(collection, '/'); t text; ok boolean;
begin
  if coalesce(app.claims() ->> 'role', '') = 'service_role' then return true; end if;
  if array_length(parts, 1) = 3 and parts[3] = 'statusLog' then
    return coalesce(rules.status_log_read(parts[1], parts[2], doc_id, d), false);
  end if;
  t := app.table_name(collection);
  if to_regprocedure(format('rules.%I(text,jsonb)', t || '_read')) is null then return false; end if;
  execute format('select rules.%I($1, $2)', t || '_read') into ok using doc_id, d;
  return coalesce(ok, false);
end $$;

-- Deletions since a time that the caller could have seen (definer: the
-- tombstone table itself is private).
create or replace function app.deleted_since(collection text, since timestamptz) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', case when collection = 'statusLog' then replace(d.collection, '/statusLog', '') || '/' || d.id else d.id end,
           'data', null,
           'updated_at', to_char(d.deleted_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))), '[]')
  from app.doc_tombstones d
  where since is not null and d.deleted_at > since
    and (case when collection = 'statusLog' then d.collection like '%/statusLog' else d.collection = deleted_since.collection end)
    and app.could_read(d.collection, d.id, d.old_data)
$$;

-- Changes since a time, oldest first: [{id, data, updated_at}] with data null
-- for a deletion. 'statusLog' means every status log entry the caller can
-- read; its ids are '<parentCollection>/<parentId>/<id>'.
-- The app asks again with since = the last updated_at it got, minus a minute
-- of overlap (a write can commit a little after its timestamp).
create or replace function app.doc_changes(collection text, since timestamptz default null, max_rows integer default 1000)
returns jsonb
language plpgsql stable security invoker set search_path = public, pg_temp as $$
declare t text; out jsonb; lim int := least(greatest(coalesce(max_rows, 1000), 1), 5000);
begin
  if collection = 'statusLog' then
    select coalesce(jsonb_agg(x order by x ->> 'updated_at', x ->> 'id'), '[]') into out from (
      select jsonb_build_object('id', s.parent_collection || '/' || s.parent_id || '/' || s.id, 'data', s.data,
                                'updated_at', to_char(s.updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) x
      from public.status_log s where since is null or s.updated_at > since
      order by s.updated_at, s.id limit lim) q;
    return out || app.deleted_since(collection, since);
  end if;
  t := app.table_name(collection);
  if position('/' in collection) > 0 or to_regclass(format('public.%I', t)) is null then
    raise exception 'permission-denied: unknown collection %', collection using errcode = '42501';
  end if;
  execute format($q$
    select coalesce(jsonb_agg(x order by x ->> 'updated_at', x ->> 'id'), '[]') from (
      select jsonb_build_object('id', d.id, 'data', d.data,
                                'updated_at', to_char(d.updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) x
      from public.%I d where $1 is null or d.updated_at > $1
      order by d.updated_at, d.id limit $2) q$q$, t) into out using since, lim;
  return out || app.deleted_since(collection, since);
end $$;

create or replace function app.doc_ids(collection text) returns jsonb
language plpgsql stable security invoker set search_path = public, pg_temp as $$
declare t text; out jsonb;
begin
  if collection = 'statusLog' then
    select coalesce(jsonb_agg(s.parent_collection || '/' || s.parent_id || '/' || s.id), '[]') into out from public.status_log s;
    return out;
  end if;
  t := app.table_name(collection);
  if position('/' in collection) > 0 or to_regclass(format('public.%I', t)) is null then
    raise exception 'permission-denied: unknown collection %', collection using errcode = '42501';
  end if;
  execute format('select coalesce(jsonb_agg(d.id), ''[]'') from public.%I d', t) into out;
  return out;
end $$;

-- Old tombstones are not needed once every app has synced past them.
create or replace function app.prune_tombstones() returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  delete from app.doc_tombstones where deleted_at < now() - interval '90 days'
$$;

revoke all on function app.doc_changes(text, timestamptz, integer), app.doc_ids(text), app.could_read(text, text, jsonb),
  app.deleted_since(text, timestamptz), app.prune_tombstones() from public;
grant execute on function app.doc_changes(text, timestamptz, integer), app.doc_ids(text), app.could_read(text, text, jsonb),
  app.deleted_since(text, timestamptz) to anon, authenticated, service_role;

create or replace function api.doc_changes(collection text, since timestamptz default null, max_rows integer default 1000) returns jsonb
language sql stable set search_path = public, pg_temp as $$ select app.doc_changes(collection, since, max_rows) $$;
create or replace function api.doc_ids(collection text) returns jsonb
language sql stable set search_path = public, pg_temp as $$ select app.doc_ids(collection) $$;
revoke all on function api.doc_changes(text, timestamptz, integer), api.doc_ids(text) from public;
grant execute on function api.doc_changes(text, timestamptz, integer), api.doc_ids(text) to anon, authenticated, service_role;
