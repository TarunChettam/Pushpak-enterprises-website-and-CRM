-- What the browser calls (through the Supabase REST API, schema "api").
--
-- Only the "api" schema is exposed to the REST API (see supabase/config.toml),
-- so a browser can reach exactly these four functions and the table reads
-- that the read policies allow. Everything else stays private.
--
--   api.doc_get(collection, id)                       getDoc
--   api.doc_query(collection, filters, order, max, count_only)
--                                                     getDocs / getCountFromServer
--   api.doc_write(collection, id, op, data)           setDoc / addDoc / updateDoc / deleteDoc
--   api.doc_batch(ops)                                writeBatch / runTransaction

create schema if not exists api;
grant usage on schema api to anon, authenticated, service_role;

-- A query over one collection, run with the caller's rights so the read
-- policies decide which documents come back.
--   filters: [[field, op, value], ...] with op one of
--            ==  !=  in  not-in  array-contains  array-contains-any  <  <=  >  >=
--   order:   [[field, "asc"|"desc"], ...]
-- Like Firestore, != / not-in / ordering skip documents without the field.
-- collection may be 'serviceJobs/<id>/statusLog'.
create or replace function app.doc_query(collection text, filters jsonb default '[]', order_by jsonb default '[]',
                                         max_rows integer default null, count_only boolean default false)
returns jsonb
language plpgsql stable security invoker set search_path = public, pg_temp as $$
declare
  parts text[] := string_to_array(collection, '/');
  t text; src text; conds text[] := array['true']; ords text[] := array[]::text[];
  f jsonb; path text[]; op text; val jsonb; v text; sql text; out jsonb;
begin
  if array_length(parts, 1) = 3 and parts[3] = 'statusLog' then
    src := format('(select id, data from public.status_log where parent_collection = %L and parent_id = %L) d', parts[1], parts[2]);
  elsif array_length(parts, 1) = 1 then
    t := app.table_name(collection);
    if to_regclass(format('public.%I', t)) is null then
      raise exception 'permission-denied: unknown collection %', collection using errcode = '42501';
    end if;
    src := format('public.%I d', t);
  else
    raise exception 'permission-denied: unknown collection %', collection using errcode = '42501';
  end if;

  if jsonb_typeof(coalesce(filters, '[]')) <> 'array' or jsonb_typeof(coalesce(order_by, '[]')) <> 'array' then
    raise exception 'filters and order must be lists' using errcode = '22023';
  end if;

  for f in select * from jsonb_array_elements(coalesce(filters, '[]')) loop
    path := case when f ->> 0 = '__name__' then null else string_to_array(f ->> 0, '.') end;
    op := f ->> 1; val := f -> 2;
    v := case when path is null then 'to_jsonb(d.id)' else format('(d.data #> %L)', path) end;
    conds := conds || case op
      when '==' then format('%s = %L::jsonb', v, val)
      when '!=' then format('(%s is not null and %s <> %L::jsonb)', v, v, val)
      when 'in' then format('%s in (select jsonb_array_elements(%L::jsonb))', v, val)
      when 'not-in' then format('(%s is not null and %s not in (select jsonb_array_elements(%L::jsonb)))', v, v, val)
      when 'array-contains' then format('(jsonb_typeof(%s) = ''array'' and %s @> jsonb_build_array(%L::jsonb))', v, v, val)
      when 'array-contains-any' then format('(jsonb_typeof(%s) = ''array'' and exists (select 1 from jsonb_array_elements(%L::jsonb) x where %s @> jsonb_build_array(x)))', v, val, v)
      when '<' then format('(jsonb_typeof(%s) = jsonb_typeof(%L::jsonb) and %s < %L::jsonb)', v, val, v, val)
      when '<=' then format('(jsonb_typeof(%s) = jsonb_typeof(%L::jsonb) and %s <= %L::jsonb)', v, val, v, val)
      when '>' then format('(jsonb_typeof(%s) = jsonb_typeof(%L::jsonb) and %s > %L::jsonb)', v, val, v, val)
      when '>=' then format('(jsonb_typeof(%s) = jsonb_typeof(%L::jsonb) and %s >= %L::jsonb)', v, val, v, val)
      else null end;
    if conds[array_length(conds, 1)] is null then
      raise exception 'unsupported filter %', op using errcode = '22023';
    end if;
  end loop;

  for f in select * from jsonb_array_elements(coalesce(order_by, '[]')) loop
    if f ->> 0 = '__name__' then
      ords := ords || format('d.id %s', case when f ->> 1 = 'desc' then 'desc' else 'asc' end);
    else
      path := string_to_array(f ->> 0, '.');
      conds := conds || format('(d.data #> %L) is not null', path);
      ords := ords || format('(d.data #> %L) %s', path, case when f ->> 1 = 'desc' then 'desc' else 'asc' end);
    end if;
  end loop;
  ords := ords || 'd.id'::text;

  if count_only then
    sql := format('select jsonb_build_object(''count'', count(*)) from %s where %s', src, array_to_string(conds, ' and '));
  else
    sql := format('select coalesce(jsonb_agg(jsonb_build_object(''id'', q.id, ''data'', q.data) order by q.n), ''[]'') from '
                  '(select d.id, d.data, row_number() over (order by %s) n from %s where %s order by %s %s) q',
                  array_to_string(ords, ', '), src, array_to_string(conds, ' and '), array_to_string(ords, ', '),
                  case when max_rows is null then '' else format('limit %s', greatest(max_rows, 0)) end);
  end if;
  execute sql into out;
  return out;
end $$;

-- Transactions: the browser reads documents, then sends its writes with a
-- "verify" entry for every document it read. Each verify locks the document
-- and fails with 40001 (the client retries) if it changed since the read,
-- which gives Firestore's transaction guarantee.
create or replace function app.verify_unchanged(collection text, doc_id text, expect jsonb) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare parts text[] := string_to_array(collection, '/'); cur jsonb;
begin
  if array_length(parts, 1) = 3 and parts[3] = 'statusLog' then
    perform 1 from public.status_log where parent_collection = parts[1] and parent_id = parts[2] and id = doc_id for update;
  elsif array_length(parts, 1) = 1 and to_regclass(format('public.%I', app.table_name(collection))) is not null then
    execute format('select 1 from public.%I where id = $1 for update', app.table_name(collection)) using doc_id;
  end if;
  -- doc_get applies the caller's read rules, so verify reveals nothing new.
  cur := app.doc_get(collection, doc_id) -> 'data';
  if cur is distinct from nullif(expect, 'null'::jsonb) then
    raise exception 'aborted: % % changed during the transaction', collection, doc_id using errcode = '40001';
  end if;
end $$;

create or replace function app.doc_batch(ops jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare o jsonb; r jsonb; c jsonb; results jsonb := '[]';
begin
  if jsonb_typeof(ops) <> 'array' or jsonb_array_length(ops) not between 1 and 500 then
    raise exception 'a batch holds 1 to 500 writes' using errcode = '22023';
  end if;
  for o in select * from jsonb_array_elements(ops) where value ->> 'op' = 'verify' loop
    perform app.verify_unchanged(o ->> 'collection', o ->> 'id', o -> 'expect');
  end loop;
  for o in select * from jsonb_array_elements(ops) where value ->> 'op' <> 'verify' loop
    results := results || jsonb_build_array(app.apply_write(o ->> 'collection', o ->> 'id', o ->> 'op', coalesce(o -> 'data', '{}'), false));
  end loop;
  for r in select * from jsonb_array_elements(results) loop
    c := r -> 'check';
    if not (c -> 'trusted')::boolean then
      perform app.require_rule(c ->> 't', c ->> 'op', c ->> 'parent', c ->> 'parent_id', r ->> 'id',
                               nullif(c -> 'old', 'null'::jsonb), nullif(c -> 'new', 'null'::jsonb));
    end if;
  end loop;
  select coalesce(jsonb_agg(x - 'check'), '[]') into results from jsonb_array_elements(results) x;
  return results;
end $$;

revoke all on function app.verify_unchanged(text, text, jsonb) from public;
revoke all on function app.doc_query(text, jsonb, jsonb, integer, boolean) from public;
grant execute on function app.doc_query(text, jsonb, jsonb, integer, boolean) to anon, authenticated, service_role;

-- The exposed wrappers. Parameter names are what the REST API takes.
create or replace function api.doc_get(collection text, id text) returns jsonb
language sql stable set search_path = public, pg_temp as $$ select app.doc_get(collection, id) $$;

create or replace function api.doc_query(collection text, filters jsonb default '[]', order_by jsonb default '[]',
                                         max_rows integer default null, count_only boolean default false) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select app.doc_query(collection, filters, order_by, max_rows, count_only)
$$;

create or replace function api.doc_write(collection text, id text, op text, data jsonb default '{}') returns jsonb
language sql volatile set search_path = public, pg_temp as $$ select app.doc_write(collection, id, op, data) $$;

create or replace function api.doc_batch(ops jsonb) returns jsonb
language sql volatile set search_path = public, pg_temp as $$ select app.doc_batch(ops) $$;

revoke all on all functions in schema api from public;
grant execute on all functions in schema api to anon, authenticated, service_role;
