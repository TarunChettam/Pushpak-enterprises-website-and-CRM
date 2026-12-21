-- Ported from firestore.rules: website content, counters, contact enquiries,
-- user accounts. Each function mirrors the matching `match` block; comments
-- there explain the reasons. `o` is the stored document (resource.data),
-- `n` the document after the write (request.resource.data).

-- siteContent, brands: anyone reads; Super Admin / Warehouse write.
create or replace function rules.site_content_read(id text, d jsonb) returns boolean
language sql stable as $$ select true $$;
create or replace function rules.site_content_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;

create or replace function rules.brands_read(id text, d jsonb) returns boolean
language sql stable as $$ select true $$;
create or replace function rules.brands_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;

-- counters: get by id only; create at 1 or add exactly 1.
create or replace function rules.counters_read(id text, d jsonb) returns boolean
language sql stable as $$ select false $$;
create or replace function rules.counters_get(id text, d jsonb) returns boolean
language sql stable as $$ select true $$;
create or replace function rules.counters_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select case op
    when 'delete' then app.is_admin()
    else (id ~ '^(enquiry|productreg|publicservice)-[0-9]{6}$'
          or (app.is_signed_in()
              and (id ~ '^(sparerequest|localpurchase|claim|return|servicejob|centerrequest|dealerorder|dealersale|distributororder|distributorsale|rma)-[0-9]{6}$'
                   or id = 'sparepart-master')))
         and app.has_only(app.keys(n), array['value'])
         and case op
               when 'create' then n -> 'value' = '1'::jsonb
               else app.num(n -> 'value') = app.num(o -> 'value') + 1
             end
  end
$$;

-- contactEnquiries: anyone creates a valid enquiry; admins manage.
create or replace function rules.contact_enquiries_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.contact_enquiries_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select case op
    when 'create' then
      app.has_all(app.keys(n), array['ticketId', 'name', 'phone', 'message', 'createdAt'])
      and app.is_string(n -> 'ticketId') and (n ->> 'ticketId') ~ '^PE-[A-Z]+-[0-9]{8}-[0-9]{4}-[A-Za-z]+$'
      and app.is_string(n -> 'name') and app.size(n -> 'name') between 1 and 100
      and app.is_string(n -> 'phone') and (n ->> 'phone') ~ '^[6-9][0-9]{9}$'
      and app.is_string(n -> 'message') and app.size(n -> 'message') between 1 and 2000
    else app.is_admin()
  end
$$;

-- users: own profile, admins, and the narrow staff / distributor views.
create or replace function rules.users_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.has_auth() and (
       app.uid() = id
    or app.is_admin()
    or (app.is_area_manager() and coalesce(d ->> 'role' in ('servicecenter', 'technician'), false))
    or (app.is_staff() and coalesce(d ->> 'role' in ('technician', 'servicecenter'), false))
    or (app.is_distributor() and d ->> 'role' = 'dealer' and coalesce(d ->> 'distributorUid', '') = app.uid()))
$$;

create or replace function rules.users_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select case op
    when 'create' then app.is_admin() and ((n ->> 'role') <> 'superadmin' or app.is_super_admin())
    when 'delete' then app.is_admin()
    else
      (app.is_admin()
        and ((n ->> 'role') <> 'superadmin' or app.is_super_admin())
        and ((o ->> 'role') <> 'superadmin' or app.is_super_admin()))
      or (app.is_signed_in() and app.uid() = id
        and n -> 'role' = o -> 'role'
        and not app.has_any(app.affected_keys(o, n), array[
          'districtsCovered', 'pincodesCovered', 'brandsAuthorized', 'linkedServiceCenterUid', 'createdAt',
          'distributionType', 'distributorUid', 'distributorName', 'accountType', 'contractEndDate', 'skills', 'phone10',
          'accessDisabled', 'disabledByAdmin']))
      or (app.is_staff() and o ->> 'role' = 'technician'
        and app.has_only(app.affected_keys(o, n), array['linkedServiceCenterUid', 'updatedAt'])
        and (
          ((not (o ? 'linkedServiceCenterUid') or o -> 'linkedServiceCenterUid' = 'null'::jsonb)
            and n ->> 'linkedServiceCenterUid' = app.uid())
          or (o ->> 'linkedServiceCenterUid' = app.uid() and n -> 'linkedServiceCenterUid' = 'null'::jsonb)))
  end
$$;

-- statusLog under serviceJobs / centerRequests / publicServiceRequests.
create or replace function rules.status_log_read(parent_collection text, parent_id text, id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin() or case parent_collection
    when 'serviceJobs' then
      app.in_my_area(app.doc('serviceJobs', parent_id) -> 'district')
      or (app.is_signed_in() and app.doc('serviceJobs', parent_id) ->> 'technicianUid' = app.uid())
    when 'centerRequests' then
      app.in_my_area(app.doc('centerRequests', parent_id) -> 'district')
      or (app.is_signed_in() and (app.doc('centerRequests', parent_id) ->> 'serviceCenterUid' = app.uid()
                                  or app.doc('centerRequests', parent_id) ->> 'technicianUid' = app.uid()))
    when 'publicServiceRequests' then
      app.in_my_area(app.doc('publicServiceRequests', parent_id) -> 'district')
    else false
  end
$$;

create or replace function rules.status_log_write(op text, parent_collection text, parent_id text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select case op
    when 'create' then coalesce(rules.status_log_read(parent_collection, parent_id, id, n), false)
    else app.is_admin()
  end
$$;

drop policy if exists firestore_read on public.status_log;
create policy firestore_read on public.status_log for select to anon, authenticated
  using (rules.status_log_read(parent_collection, parent_id, id, data));

do $$ begin perform app.attach_read_policy(c) from unnest(array['siteContent', 'brands', 'counters', 'contactEnquiries', 'users']) c; end $$;
