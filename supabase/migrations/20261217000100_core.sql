-- Core of the Firestore-to-Postgres move.
--
-- Every Firestore collection becomes one table with the same document ids:
--   id text primary key, data jsonb (the document), created_at, updated_at.
-- Access rules live in schema `rules`, one pair of functions per table,
-- ported one-for-one from firestore.rules:
--   rules.<table>_read(id, data)                 -> may this caller read the row?
--   rules.<table>_get(id, data)    (optional)    -> single-document read, when it
--                                                   differs from listing (Firestore `allow get`)
--   rules.<table>_write(op, id, old, new)        -> op is 'create' | 'update' | 'delete'
-- Browsers read through row-level security (the _read policy) and write only
-- through app.doc_write / app.doc_batch, which apply the _write rule. Server
-- code (service_role) bypasses both, like the Firebase Admin SDK.
--
-- Typed values inside `data`:
--   timestamp  {"$ts": "2026-12-17T08:00:00.000000Z"}
-- Write sentinels (resolved by app.doc_write before the rule runs):
--   {"$op":"serverTimestamp"} {"$op":"delete"} {"$op":"increment","n":1}
--   {"$op":"arrayUnion","v":[...]} {"$op":"arrayRemove","v":[...]}

create extension if not exists pgcrypto;

create schema if not exists app;
create schema if not exists rules;

grant usage on schema app to anon, authenticated, service_role;
grant usage on schema rules to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Caller identity
-- ---------------------------------------------------------------------------

-- The caller's JWT claims (Supabase sets request.jwt.claims per request).
create or replace function app.claims() returns jsonb
language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

-- The app-level user id. Accounts moved from Firebase keep their Firebase uid
-- in app_metadata.uid so every stored reference (serviceCenterUid, ...) stays
-- valid; new accounts use their Supabase id.
create or replace function app.uid() returns text
language sql stable as $$
  select coalesce(app.claims() -> 'app_metadata' ->> 'uid',
                  case when app.claims() ->> 'role' = 'authenticated' then app.claims() ->> 'sub' end)
$$;

-- Server time for this request; equals every serverTimestamp written in it.
create or replace function app.now_ts() returns jsonb
language sql stable as $$
  select jsonb_build_object('$ts', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
$$;

-- jsonb timestamp ({"$ts": iso} or an ISO string) -> timestamptz; null otherwise.
create or replace function app.ts(v jsonb) returns timestamptz
language plpgsql immutable as $$
begin
  if v is null then return null; end if;
  if jsonb_typeof(v) = 'object' and v ? '$ts' then return (v ->> '$ts')::timestamptz; end if;
  if jsonb_typeof(v) = 'string' then return (v #>> '{}')::timestamptz; end if;
  return null;
exception when others then return null;
end $$;

create or replace function app.is_ts(v jsonb) returns boolean
language sql immutable as $$
  select v is not null and jsonb_typeof(v) = 'object' and v ? '$ts' and app.ts(v) is not null
$$;

-- ---------------------------------------------------------------------------
-- Small helpers used by the ported rules
-- ---------------------------------------------------------------------------

-- Top-level keys whose value was added, removed or changed (Firestore
-- request.resource.data.diff(resource.data).affectedKeys()).
create or replace function app.affected_keys(old_d jsonb, new_d jsonb) returns text[]
language sql immutable as $$
  select coalesce(array_agg(k order by k), '{}')
  from (
    select k from jsonb_object_keys(coalesce(old_d, '{}')) k
    union
    select k from jsonb_object_keys(coalesce(new_d, '{}')) k
  ) keys(k)
  where (coalesce(old_d, '{}') -> k) is distinct from (coalesce(new_d, '{}') -> k)
$$;

create or replace function app.keys(d jsonb) returns text[]
language sql immutable as $$
  select coalesce(array_agg(k), '{}') from jsonb_object_keys(coalesce(d, '{}')) k
$$;

create or replace function app.has_only(ks text[], allowed text[]) returns boolean
language sql immutable as $$ select ks <@ allowed $$;

create or replace function app.has_any(ks text[], candidates text[]) returns boolean
language sql immutable as $$ select ks && candidates $$;

create or replace function app.has_all(ks text[], required text[]) returns boolean
language sql immutable as $$ select ks @> required $$;

-- Firestore `x is string` / `x is number` / ...
create or replace function app.is_string(v jsonb) returns boolean
language sql immutable as $$ select v is not null and jsonb_typeof(v) = 'string' $$;
create or replace function app.is_number(v jsonb) returns boolean
language sql immutable as $$ select v is not null and jsonb_typeof(v) = 'number' $$;
create or replace function app.is_int(v jsonb) returns boolean
language sql immutable as $$ select v is not null and jsonb_typeof(v) = 'number' and (v::text)::numeric = trunc((v::text)::numeric) $$;
create or replace function app.is_bool(v jsonb) returns boolean
language sql immutable as $$ select v is not null and jsonb_typeof(v) = 'boolean' $$;
create or replace function app.is_list(v jsonb) returns boolean
language sql immutable as $$ select v is not null and jsonb_typeof(v) = 'array' $$;
create or replace function app.is_map(v jsonb) returns boolean
language sql immutable as $$ select v is not null and jsonb_typeof(v) = 'object' and not (v ? '$ts') $$;

-- Firestore `size()` for strings, lists and maps.
create or replace function app.size(v jsonb) returns integer
language sql immutable as $$
  select case jsonb_typeof(v)
    when 'string' then char_length(v #>> '{}')
    when 'array' then jsonb_array_length(v)
    when 'object' then (select count(*)::int from jsonb_object_keys(v))
  end
$$;

create or replace function app.num(v jsonb) returns numeric
language sql immutable as $$ select case when jsonb_typeof(v) = 'number' then (v::text)::numeric end $$;

-- ---------------------------------------------------------------------------
-- Document tables
-- ---------------------------------------------------------------------------

-- camelCase collection name -> snake_case table name.
create or replace function app.table_name(collection text) returns text
language sql immutable as $$
  select lower(regexp_replace(collection, '([a-z0-9])([A-Z])', '\1_\2', 'g'))
$$;

create or replace function app.touch() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create or replace function app.make_doc_table(collection text) returns void
language plpgsql as $$
declare t text := app.table_name(collection);
begin
  execute format($f$
    create table if not exists public.%1$I (
      id text primary key default replace(gen_random_uuid()::text, '-', ''),
      data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )$f$, t);
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from anon, authenticated', t);
  execute format('grant select on public.%I to anon, authenticated', t);
  execute format('drop trigger if exists touch on public.%I', t);
  execute format('create trigger touch before update on public.%I for each row execute function app.touch()', t);
  execute format('comment on table public.%I is %L', t, 'Firestore collection ' || collection);
end $$;

-- Re-creates the read policy for a table from rules.<table>_read, if it exists.
-- Without one, browsers can read nothing (Firestore's default deny).
create or replace function app.attach_read_policy(collection text) returns void
language plpgsql as $$
declare t text := app.table_name(collection);
begin
  execute format('drop policy if exists firestore_read on public.%I', t);
  if to_regprocedure(format('rules.%I(text,jsonb)', t || '_read')) is not null then
    execute format('create policy firestore_read on public.%I for select to anon, authenticated using (rules.%I(id, data))', t, t || '_read');
  end if;
end $$;

-- Sub-collection statusLog (under serviceJobs, centerRequests and
-- publicServiceRequests): one table, keyed by parent.
create table if not exists public.status_log (
  parent_collection text not null,
  parent_id text not null,
  id text not null default replace(gen_random_uuid()::text, '-', ''),
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (parent_collection, parent_id, id)
);
alter table public.status_log enable row level security;
revoke all on public.status_log from anon, authenticated;
grant select on public.status_log to anon, authenticated;

do $$
declare c text;
begin
  foreach c in array array[
    'auditLogs','brandReturns','brands','bugReports','categoryHistory','centerRequests','centerTechnicians',
    'changeRequests','claims','closeCodes','contactEnquiries','counters','customerTracking','dealerCustomers',
    'dealerEnquiries','dealerOrders','dealerSales','distributorCustomers','distributorEnquiries','distributorOrders',
    'distributorProductRegistrations','distributorSales','docExpiryAlerts','inventory','invoiceCounters','invoices',
    'ledgerEntries','localPurchases','lookupLimits','messageLog','messageTemplates','notifications','payments',
    'pincodes','priceLists','productAttributes','productCategories','productModels','productMovements',
    'productRegistrations','productStock','products','publicLocations','publicServiceRequests','publicTicketStatus',
    'registrationSerials','returns','rmaRequests','scheduleLocks','serialNumbers','serviceCenterProfiles',
    'serviceCenterTimeline','serviceChargeRates','serviceFeedback','serviceJobs','settings','siteContent',
    'slaEscalations','slaRules','spareParts','spareRequests','stockMovements','stockOps','stockReceipts',
    'supportTickets','technicianAvailability','technicianTimeline','tradeAccounts','tradePayments','unitSerials',
    'users','walletTransactions','warrantyPlans']
  loop
    perform app.make_doc_table(c);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Reading other documents from inside a rule (Firestore get()/exists())
-- ---------------------------------------------------------------------------

create or replace function app.doc(collection text, doc_id text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d jsonb;
begin
  if doc_id is null then return null; end if;
  execute format('select data from public.%I where id = $1', app.table_name(collection)) into d using doc_id;
  return d;
end $$;

create or replace function app.doc_exists(collection text, doc_id text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select app.doc(collection, doc_id) is not null
$$;

-- ---------------------------------------------------------------------------
-- Role helpers (firestore.rules "Helper functions")
-- ---------------------------------------------------------------------------

create or replace function app.me() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select data from public.users where id = app.uid()
$$;

create or replace function app.has_auth() returns boolean
language sql stable as $$ select app.uid() is not null $$;

create or replace function app.caller_role() returns text
language sql stable as $$ select app.me() ->> 'role' $$;

create or replace function app.caller_active() returns boolean
language sql stable as $$
  select app.me() is not null and coalesce(app.me() -> 'accessDisabled', 'false'::jsonb) <> 'true'::jsonb
$$;

create or replace function app.is_signed_in() returns boolean
language sql stable as $$
  select coalesce(app.has_auth() and app.caller_role() <> 'customer' and app.caller_active(), false)
$$;

create or replace function app.is_customer() returns boolean
language sql stable as $$
  select coalesce(app.has_auth() and app.caller_role() = 'customer' and app.caller_active(), false)
$$;

create or replace function app.my_phone() returns text
language sql stable as $$ select app.me() ->> 'phone10' $$;

create or replace function app.is_admin() returns boolean
language sql stable as $$ select app.is_signed_in() and coalesce(app.caller_role() in ('superadmin', 'warehouse'), false) $$;

create or replace function app.is_super_admin() returns boolean
language sql stable as $$ select app.is_signed_in() and coalesce(app.caller_role() = 'superadmin', false) $$;

create or replace function app.is_area_manager() returns boolean
language sql stable as $$ select app.is_signed_in() and coalesce(app.caller_role() = 'areamanager', false) $$;

create or replace function app.my_districts() returns jsonb
language sql stable as $$ select coalesce(app.me() -> 'districtsCovered', '[]'::jsonb) $$;

create or replace function app.in_my_area(district jsonb) returns boolean
language sql stable as $$
  select app.is_area_manager() and app.is_string(district)
     and coalesce(app.my_districts() @> jsonb_build_array(district), false)
$$;

create or replace function app.center_in_my_area(center_uid jsonb) returns boolean
language sql stable as $$
  select app.is_area_manager() and app.is_string(center_uid)
     and app.doc_exists('serviceCenterProfiles', center_uid #>> '{}')
     and app.in_my_area(coalesce(app.doc('serviceCenterProfiles', center_uid #>> '{}') -> 'district', '""'::jsonb))
$$;

create or replace function app.is_staff() returns boolean
language sql stable as $$
  select app.is_signed_in() and coalesce(app.caller_role() in ('superadmin', 'warehouse', 'servicecenter', 'technician'), false)
$$;

create or replace function app.is_distributor() returns boolean
language sql stable as $$ select app.is_signed_in() and coalesce(app.caller_role() = 'distributor', false) $$;

-- ---------------------------------------------------------------------------
-- Writes from browsers
-- ---------------------------------------------------------------------------

-- Replaces write sentinels using the old value at the same place.
create or replace function app.resolve_sentinels(v jsonb, old_v jsonb) returns jsonb
language plpgsql stable as $$
declare
  k text; out jsonb; op text; base jsonb;
begin
  if v is null or jsonb_typeof(v) <> 'object' then return v; end if;
  op := v ->> '$op';
  if op is not null then
    case op
      when 'serverTimestamp' then return app.now_ts();
      when 'increment' then
        return to_jsonb(coalesce(app.num(old_v), 0) + coalesce(app.num(v -> 'n'), 0));
      when 'arrayUnion' then
        base := case when jsonb_typeof(old_v) = 'array' then old_v else '[]'::jsonb end;
        select base || coalesce(jsonb_agg(e), '[]') into out
          from jsonb_array_elements(v -> 'v') e where not base @> jsonb_build_array(e);
        return out;
      when 'arrayRemove' then
        base := case when jsonb_typeof(old_v) = 'array' then old_v else '[]'::jsonb end;
        select coalesce(jsonb_agg(e), '[]') into out
          from jsonb_array_elements(base) e where not (v -> 'v') @> jsonb_build_array(e);
        return out;
      when 'delete' then return v; -- removed by the caller
      else raise exception 'unknown write sentinel %', op using errcode = '22023';
    end case;
  end if;
  if v ? '$ts' then return v; end if;
  out := '{}'::jsonb;
  for k in select jsonb_object_keys(v) loop
    if (v -> k ->> '$op') = 'delete' then continue; end if;
    out := out || jsonb_build_object(k, app.resolve_sentinels(v -> k, case when jsonb_typeof(old_v) = 'object' then old_v -> k end));
  end loop;
  return out;
end $$;

-- Deep merge used by set(..., {merge: true}): maps merge, everything else replaces.
create or replace function app.deep_merge(a jsonb, b jsonb) returns jsonb
language plpgsql immutable as $$
declare k text; out jsonb := coalesce(a, '{}');
begin
  for k in select jsonb_object_keys(b) loop
    if (b -> k ->> '$op') = 'delete' then out := out - k;
    elsif app.is_map(out -> k) and app.is_map(b -> k) and not (b -> k ? '$op') then
      out := jsonb_set(out, array[k], app.deep_merge(out -> k, b -> k));
    else out := jsonb_set(out, array[k], b -> k);
    end if;
  end loop;
  return out;
end $$;

-- updateDoc: keys are field paths ("a.b.c"); a delete sentinel removes the field.
create or replace function app.apply_update(old_d jsonb, patch jsonb) returns jsonb
language plpgsql immutable as $$
declare k text; path text[]; out jsonb := old_d; i int;
begin
  for k in select jsonb_object_keys(patch) loop
    path := string_to_array(k, '.');
    if (patch -> k ->> '$op') = 'delete' then
      out := out #- path;
    else
      -- create missing parent maps
      for i in 1 .. array_length(path, 1) - 1 loop
        if not app.is_map(out #> path[1:i]) then out := jsonb_set(out, path[1:i], '{}'::jsonb); end if;
      end loop;
      out := jsonb_set(out, path, patch -> k, true);
    end if;
  end loop;
  return out;
end $$;

-- Resolves sentinels in a patch against the old document, path by path.
create or replace function app.resolve_patch(old_d jsonb, patch jsonb) returns jsonb
language plpgsql stable as $$
declare k text; out jsonb := '{}';
begin
  for k in select jsonb_object_keys(patch) loop
    if (patch -> k ->> '$op') = 'delete' then
      out := out || jsonb_build_object(k, patch -> k);
    else
      out := out || jsonb_build_object(k, app.resolve_sentinels(patch -> k, old_d #> string_to_array(k, '.')));
    end if;
  end loop;
  return out;
end $$;

create or replace function app.check_rule(t text, op text, doc_id text, old_d jsonb, new_d jsonb) returns boolean
language plpgsql stable as $$
declare ok boolean;
begin
  if to_regprocedure(format('rules.%I(text,text,jsonb,jsonb)', t || '_write')) is null then
    return false;
  end if;
  execute format('select rules.%I($1, $2, $3, $4)', t || '_write') into ok using op, doc_id, old_d, new_d;
  return coalesce(ok, false);
end $$;

-- One write, Firestore semantics:
--   op 'set'    create or replace (create rule if new, update rule if it exists)
--   op 'merge'  set with {merge: true}
--   op 'create' create only (fails if it exists) - used by addDoc and transactions
--   op 'update' update existing (field paths allowed); fails if missing
--   op 'delete'
-- collection is 'serviceJobs' or, for a status log, 'serviceJobs/<id>/statusLog'.
-- Returns {"id": ..., "data": ...} (data null after delete).
create or replace function app.apply_write(collection text, doc_id text, op text, payload jsonb, check_now boolean)
returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  parts text[] := string_to_array(collection, '/');
  t text; old_d jsonb; new_d jsonb; rule_op text; trusted boolean;
  v_parent text; v_parent_id text;
begin
  -- security definer runs as the owner, so trust is judged by the request's role
  trusted :=coalesce(app.claims() ->> 'role', '') = 'service_role';
  if doc_id is null or doc_id = '' then doc_id := replace(gen_random_uuid()::text, '-', ''); end if;
  if doc_id ~ '/' then raise exception 'invalid document id' using errcode = '22023'; end if;

  if array_length(parts, 1) = 3 and parts[3] = 'statusLog' then
    t := 'status_log'; v_parent := parts[1]; v_parent_id := parts[2];
    select data into old_d from public.status_log
      where parent_collection = v_parent and parent_id = v_parent_id and id = doc_id for update;
  elsif array_length(parts, 1) = 1 then
    t := app.table_name(collection);
    if to_regclass(format('public.%I', t)) is null then
      raise exception 'permission-denied: unknown collection %', collection using errcode = '42501';
    end if;
    execute format('select data from public.%I where id = $1 for update', t) into old_d using doc_id;
  else
    raise exception 'permission-denied: unknown collection %', collection using errcode = '42501';
  end if;

  case op
    when 'set' then new_d := app.resolve_sentinels(payload, null);
    when 'create' then
      if old_d is not null then raise exception 'already-exists' using errcode = '23505'; end if;
      new_d := app.resolve_sentinels(payload, null);
    when 'merge' then new_d := app.deep_merge(old_d, app.resolve_patch(coalesce(old_d, '{}'), payload));
    when 'update' then
      if old_d is null then raise exception 'not-found' using errcode = 'P0002'; end if;
      new_d := app.apply_update(old_d, app.resolve_patch(old_d, payload));
    when 'delete' then new_d := null;
    else raise exception 'unknown op %', op using errcode = '22023';
  end case;

  rule_op := case when op = 'delete' then 'delete' when old_d is null then 'create' else 'update' end;
  if op = 'delete' and old_d is null then
    rule_op := 'delete';
  end if;

  if not trusted and check_now then
    perform app.require_rule(t, rule_op, v_parent, v_parent_id, doc_id, old_d, new_d);
  end if;

  if t = 'status_log' then
    if op = 'delete' then
      delete from public.status_log where parent_collection = v_parent and parent_id = v_parent_id and id = doc_id;
    else
      insert into public.status_log (parent_collection, parent_id, id, data) values (v_parent, v_parent_id, doc_id, new_d)
        on conflict (parent_collection, parent_id, id) do update set data = excluded.data, updated_at = now();
    end if;
  elsif op = 'delete' then
    execute format('delete from public.%I where id = $1', t) using doc_id;
  else
    execute format('insert into public.%I (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data', t)
      using doc_id, new_d;
  end if;
  return jsonb_build_object('id', doc_id, 'data', new_d, 'check', jsonb_build_object(
    't', t, 'op', rule_op, 'parent', v_parent, 'parent_id', v_parent_id, 'old', old_d, 'new', new_d, 'trusted', trusted));
end $$;

create or replace function app.require_rule(t text, rule_op text, v_parent text, v_parent_id text, doc_id text, old_d jsonb, new_d jsonb)
returns void language plpgsql stable as $$
begin
  if t = 'status_log' then
    if not coalesce(rules.status_log_write(rule_op, v_parent, v_parent_id, doc_id, old_d, new_d), false) then
      raise exception 'permission-denied' using errcode = '42501';
    end if;
  elsif not app.check_rule(t, rule_op, doc_id, old_d, new_d) then
    raise exception 'permission-denied' using errcode = '42501';
  end if;
end $$;

create or replace function app.doc_write(collection text, doc_id text, op text, payload jsonb default '{}'::jsonb)
returns jsonb
language sql volatile security definer set search_path = public, pg_temp as $$
  select app.apply_write(collection, doc_id, op, payload, true) - 'check'
$$;

-- Several writes, all or nothing (Firestore writeBatch / simple transactions).
-- ops: [{"collection":..,"id":..,"op":..,"data":{..}}, ...]
-- Every write is applied first and the rules are checked afterwards, so a
-- rule that reads another document of the same batch sees it as written
-- (Firestore getAfter()).
create or replace function app.doc_batch(ops jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare o jsonb; r jsonb; c jsonb; results jsonb := '[]';
begin
  if jsonb_typeof(ops) <> 'array' or jsonb_array_length(ops) not between 1 and 500 then
    raise exception 'a batch holds 1 to 500 writes' using errcode = '22023';
  end if;
  for o in select * from jsonb_array_elements(ops) loop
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

-- Single-document read (Firestore getDoc): uses rules.<table>_get when the
-- collection allows get but not list, else the read policy.
create or replace function app.doc_get(collection text, doc_id text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare t text; d jsonb; ok boolean; trusted boolean := coalesce(app.claims() ->> 'role', '') = 'service_role';
  parts text[] := string_to_array(collection, '/');
begin
  if array_length(parts, 1) = 3 and parts[3] = 'statusLog' then
    select data into d from public.status_log where parent_collection = parts[1] and parent_id = parts[2] and id = doc_id;
    if d is null then
      ok := trusted or coalesce(rules.status_log_read(parts[1], parts[2], doc_id, '{}'::jsonb), false);
    else
      ok := trusted or coalesce(rules.status_log_read(parts[1], parts[2], doc_id, d), false);
    end if;
    if not ok then raise exception 'permission-denied' using errcode = '42501'; end if;
    return jsonb_build_object('id', doc_id, 'exists', d is not null, 'data', d);
  end if;
  t := app.table_name(collection);
  if array_length(parts, 1) <> 1 or to_regclass(format('public.%I', t)) is null then
    raise exception 'permission-denied: unknown collection %', collection using errcode = '42501';
  end if;
  execute format('select data from public.%I where id = $1', t) into d using doc_id;
  if not trusted then
    if to_regprocedure(format('rules.%I(text,jsonb)', t || '_get')) is not null then
      execute format('select rules.%I($1, $2)', t || '_get') into ok using doc_id, d;
    elsif to_regprocedure(format('rules.%I(text,jsonb)', t || '_read')) is not null then
      execute format('select rules.%I($1, $2)', t || '_read') into ok using doc_id, d;
    else
      ok := false;
    end if;
    -- A missing document reads as "not found" only when the caller could read it if it existed.
    if not coalesce(ok, false) then raise exception 'permission-denied' using errcode = '42501'; end if;
  end if;
  return jsonb_build_object('id', doc_id, 'exists', d is not null, 'data', d);
end $$;

revoke all on function app.apply_write(text, text, text, jsonb, boolean) from public;
revoke all on function app.doc_write(text, text, text, jsonb) from public;
revoke all on function app.doc_batch(jsonb) from public;
revoke all on function app.doc_get(text, text) from public;
grant execute on function app.doc_write(text, text, text, jsonb) to anon, authenticated, service_role;
grant execute on function app.doc_batch(jsonb) to anon, authenticated, service_role;
grant execute on function app.doc_get(text, text) to anon, authenticated, service_role;
