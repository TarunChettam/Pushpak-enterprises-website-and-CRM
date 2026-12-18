-- Ported from firestore.rules: service tickets (serviceJobs, centerRequests,
-- centerTechnicians), dealer and distributor records and orders, product
-- registrations, website tickets, public ticket status and close codes.
-- `o` = stored document (resource.data), `n` = after the write
-- (request.resource.data). Firestore's `.get(field, default) == ...` is
-- written with `is not distinct from` so missing-vs-missing compares equal.

-- ---------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------

-- If n is o with exactly one element appended, returns that element; else null.
create or replace function app.appended_one(o jsonb, n jsonb) returns jsonb
language plpgsql immutable as $$
declare base jsonb := case when jsonb_typeof(o) = 'array' then o else '[]'::jsonb end; len int;
begin
  if jsonb_typeof(n) <> 'array' then return null; end if;
  len := jsonb_array_length(base);
  if jsonb_array_length(n) <> len + 1 then return null; end if;
  if len > 0 and (select jsonb_agg(e order by i) from jsonb_array_elements(n) with ordinality x(e, i) where i <= len) <> base then
    return null;
  end if;
  return n -> len;
end $$;

-- Orders: the seller steps an order forward one status at a time.
create or replace function app.order_step_ok(from_s text, to_s text) returns boolean
language sql immutable as $$
  select coalesce((from_s = 'placed' and to_s in ('confirmed', 'rejected', 'cancelled'))
      or (from_s = 'confirmed' and to_s in ('dispatched', 'cancelled'))
      or (from_s = 'dispatched' and to_s = 'delivered'), false)
$$;

-- Approving a priced Head Office order: within credit and nothing overdue,
-- unless Super Admin overrides with a written reason.
create or replace function app.approval_credit_ok(o jsonb, n jsonb, buyer_uid text) returns boolean
language sql stable as $$
  select coalesce(
    (app.is_super_admin() and n -> 'creditOverride' = 'true'::jsonb
      and app.is_string(coalesce(n -> 'statusNote', '""')) and app.size(coalesce(n -> 'statusNote', '""')) >= 5)
    or (coalesce(n -> 'creditOverride', 'false'::jsonb) = 'false'::jsonb
      and app.doc_exists('tradeAccounts', buyer_uid)
      and coalesce(app.num(app.doc('tradeAccounts', buyer_uid) -> 'outstanding'), 0) + app.num(o -> 'totals' -> 'total')
          <= coalesce(app.num(app.doc('tradeAccounts', buyer_uid) -> 'creditLimit'), 0)
      and (coalesce(app.doc('tradeAccounts', buyer_uid) -> 'oldestUnpaidDue', 'null'::jsonb) = 'null'::jsonb
           or app.ts(app.doc('tradeAccounts', buyer_uid) -> 'oldestUnpaidDue') > now())),
    false)
$$;

create or replace function app.seller_order_update_ok(o jsonb, n jsonb, credit_buyer text) returns boolean
language sql stable as $$
  with c as (select app.affected_keys(o, n) k)
  select coalesce(
    app.has_only(c.k, array['status', 'updatedAt', 'statusNote', 'dispatch', 'repriceRequestedAt', 'creditOverride', 'dispatchRequest', 'stockRecheckAt'])
    and (not app.has_any(c.k, array['dispatchRequest', 'stockRecheckAt'])
         or (o ->> 'status' = 'confirmed' and n ->> 'status' = 'confirmed'
             and (not app.has_any(c.k, array['dispatchRequest'])
                  or (n -> 'dispatchRequest' ->> 'byUid' = app.uid()
                      and app.is_map(n -> 'dispatchRequest' -> 'serials')
                      and n -> 'dispatchRequest' -> 'requestedAt' = app.now_ts()))))
    and ((n -> 'status' = o -> 'status'
          and not app.has_any(c.k, array['creditOverride'])
          and (not app.has_any(c.k, array['repriceRequestedAt']) or o ->> 'status' = 'placed'))
         or (app.order_step_ok(o ->> 'status', n ->> 'status')
             and (n ->> 'status' <> 'dispatched' or not (o ? 'lines'))
             and (n ->> 'status' <> 'confirmed'
                  or not (o ? 'lines')
                  or (coalesce(o -> 'pricing' ->> 'status', '') = 'ok'
                      and (credit_buyer = '' or app.approval_credit_ok(o, n, credit_buyer)))))),
    false)
  from c
$$;

create or replace function app.buyer_cancel_ok(o jsonb, n jsonb) returns boolean
language sql immutable as $$
  select coalesce(o ->> 'status' = 'placed' and n ->> 'status' = 'cancelled'
    and app.has_only(app.affected_keys(o, n), array['status', 'updatedAt', 'statusNote']), false)
$$;

create or replace function app.new_order_lines_ok(n jsonb) returns boolean
language sql stable as $$
  select coalesce(app.is_list(n -> 'lines')
    and app.size(n -> 'lines') between 1 and 50
    and app.is_string(coalesce(n -> 'notes', '""')) and app.size(coalesce(n -> 'notes', '""')) <= 1000
    and n ->> 'status' = 'placed'
    and n -> 'createdAt' = app.now_ts(), false)
$$;

-- Fields only the server writes on tickets.
create or replace function app.job_billing_fields() returns text[]
language sql immutable as $$ select array['warrantyStatus', 'serviceCharge', 'billingType', 'billingStatus', 'billingTotal', 'billedAt',
  'billingComputedAt', 'billingPayer', 'customerFeedback', 'billingRequest', 'claimId', 'claimDocId', 'billingRejected',
  'billingDecidedAt', 'sparePartsCost', 'otherCharges', 'customerPaymentMethod', 'customerPaymentRef', 'customerConfirmation'] $$;

create or replace function app.job_tech_locked_fields() returns text[]
language sql immutable as $$ select array['warrantyStatus', 'serviceCharge', 'billingType', 'billingStatus', 'billingTotal', 'billedAt',
  'billingComputedAt', 'billingPayer', 'customerFeedback', 'lifecycleRejected', 'scheduleRejected', 'assignmentRejected',
  'appointmentMissed', 'escalation', 'idCheck', 'customerConfirmation'] $$;

create or replace function app.request_server_fields() returns text[]
language sql immutable as $$ select array['intakeWarranty', 'possibleDuplicateOf', 'assignmentRejected', 'scheduleRejected',
  'lifecycleRejected', 'appointmentMissed', 'escalation', 'idCheck', 'billingComputedAt', 'customerFeedback', 'customerConfirmation'] $$;

-- Read/write by an owner field (dealerUid, distributorUid, ...) or admin.
create or replace function app.owned_read(d jsonb, owner_field text) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> owner_field = app.uid(), false)) $$;

create or replace function app.owned_write(op text, o jsonb, n jsonb, owner_field text) returns boolean
language sql stable as $$
  select case op when 'create' then app.owned_read(n, owner_field) else app.owned_read(o, owner_field) end
$$;

-- ---------------------------------------------------------------------------
-- serviceJobs
-- ---------------------------------------------------------------------------

create or replace function rules.service_jobs_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or (app.is_signed_in() and coalesce(d ->> 'technicianUid' = app.uid(), false))
    or app.in_my_area(d -> 'district')
    or (app.is_distributor() and coalesce(d ->> 'status' in ('assigned', 'accepted', 'on_the_way', 'at_customer', 'in_progress', 'waiting_spare'), false))
$$;

create or replace function rules.service_jobs_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'create' then app.is_admin()
      or (app.in_my_area(n -> 'district') and not app.has_any(app.keys(n), app.job_billing_fields()))
      or (app.is_signed_in() and n ->> 'technicianUid' = app.uid() and not app.has_any(app.keys(n), app.job_tech_locked_fields()))
    else app.is_admin()
      or (app.in_my_area(o -> 'district') and (n -> 'district') is not distinct from (o -> 'district')
          and not app.has_any(app.affected_keys(o, n), app.job_billing_fields()))
      or (app.is_signed_in() and o ->> 'technicianUid' = app.uid()
          and not app.has_any(app.affected_keys(o, n), app.job_tech_locked_fields()))
  end, false)
$$;

-- ---------------------------------------------------------------------------
-- centerRequests
-- ---------------------------------------------------------------------------

create or replace function rules.center_requests_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or app.in_my_area(d -> 'district')
    or (app.is_signed_in() and coalesce(d ->> 'serviceCenterUid' = app.uid(), false))
    or (app.is_signed_in() and coalesce(d ->> 'technicianUid' = app.uid(), false))
    or (app.is_distributor() and coalesce(d ->> 'status' in ('new', 'assigned', 'accepted', 'on_the_way', 'at_customer', 'in_progress', 'waiting_spare'), false))
$$;

create or replace function rules.center_requests_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'create' then
      (app.is_admin() or app.in_my_area(n -> 'district')
        or (app.is_signed_in() and n ->> 'serviceCenterUid' = app.uid()))
      and not app.has_any(app.keys(n), app.request_server_fields())
    else
      not app.has_any(app.affected_keys(o, n), app.request_server_fields() || array[
        'warrantyStatus', 'serviceCharge', 'sparePartsCost', 'otherCharges', 'billingTotal', 'billingType', 'billingStatus',
        'billedAt', 'claimId', 'claimDocId', 'customerPaymentMethod', 'customerPaymentRef', 'billingRejected', 'billingDecidedAt', 'billingPayer'])
      and (not app.has_any(app.affected_keys(o, n), array['billingRequest'])
           or (o ->> 'serviceCenterUid' = app.uid()
               and n -> 'billingRequest' ->> 'byUid' = app.uid()
               and n -> 'billingRequest' -> 'requestedAt' = app.now_ts()))
      and (app.is_admin()
        or (app.in_my_area(o -> 'district') and (n -> 'district') is not distinct from (o -> 'district'))
        or (app.is_signed_in() and o ->> 'serviceCenterUid' = app.uid())
        or (app.is_signed_in() and o ->> 'technicianUid' = app.uid()
            and app.has_only(app.affected_keys(o, n), array[
              'status', 'updatedAt', 'closureCode', 'actionTaken', 'partsUsedNotes', 'installationChecklist', 'closedByUid', 'closedAt',
              'closeOtp', 'customerSignature', 'beforePhotos', 'afterPhotos', 'serialNumberPhoto'])))
  end, false)
$$;

-- ---------------------------------------------------------------------------
-- centerTechnicians (roster)
-- ---------------------------------------------------------------------------

create or replace function rules.center_technicians_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or app.center_in_my_area(d -> 'serviceCenterUid')
    or (app.is_signed_in() and coalesce(d ->> 'serviceCenterUid' = app.uid(), false))
    or (app.is_signed_in() and coalesce(d ->> 'technicianUid' = app.uid(), false))
$$;

create or replace function rules.center_technicians_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin() or (app.is_signed_in() and o ->> 'serviceCenterUid' = app.uid())
    when 'create' then (app.is_admin() or (app.is_signed_in() and n ->> 'serviceCenterUid' = app.uid()))
      and not (n ? 'technicianCode')
    else
      (app.center_in_my_area(o -> 'serviceCenterUid')
        and app.has_only(app.affected_keys(o, n), array['employmentStatus', 'onboardingApproval', 'updatedAt']))
      or ((app.is_admin() or (app.is_signed_in() and o ->> 'serviceCenterUid' = app.uid()))
          and coalesce(n -> 'technicianCode', '""') = coalesce(o -> 'technicianCode', '""'))
      or (app.is_signed_in() and o ->> 'technicianUid' = app.uid()
          and (app.has_only(app.affected_keys(o, n), array[
                 'gender', 'dob', 'altPhone', 'emergencyContactName', 'emergencyContactPhone',
                 'emergencyContactRelation', 'addressLine1', 'addressLine2', 'pincode', 'area',
                 'city', 'taluk', 'district', 'state', 'vehicleInfo', 'updatedAt'])
               or (app.has_only(app.affected_keys(o, n), array['leaveRecords'])
                   and app.appended_one(o -> 'leaveRecords', n -> 'leaveRecords') ->> 'status' = 'PENDING')
               or (app.has_only(app.affected_keys(o, n), array['documents'])
                   and app.appended_one(o -> 'documents', n -> 'documents') -> 'verified' = 'false'::jsonb)))
  end, false)
$$;

-- ---------------------------------------------------------------------------
-- Dealer and distributor records
-- ---------------------------------------------------------------------------

create or replace function rules.dealer_customers_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.owned_read(d, 'dealerUid') $$;
create or replace function rules.dealer_customers_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.owned_write(op, o, n, 'dealerUid') $$;

create or replace function rules.dealer_sales_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.owned_read(d, 'dealerUid') $$;
create or replace function rules.dealer_sales_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.owned_write(op, o, n, 'dealerUid') $$;

create or replace function rules.distributor_customers_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.owned_read(d, 'distributorUid') $$;
create or replace function rules.distributor_customers_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.owned_write(op, o, n, 'distributorUid') $$;

create or replace function rules.distributor_sales_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.owned_read(d, 'distributorUid') $$;
create or replace function rules.distributor_sales_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.owned_write(op, o, n, 'distributorUid') $$;

create or replace function rules.distributor_product_registrations_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.owned_read(d, 'distributorUid') $$;
create or replace function rules.distributor_product_registrations_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.owned_write(op, o, n, 'distributorUid') $$;

create or replace function rules.distributor_enquiries_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.owned_read(d, 'distributorUid') $$;
create or replace function rules.distributor_enquiries_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.owned_write(op, o, n, 'distributorUid') $$;

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------

create or replace function rules.dealer_orders_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or (app.is_signed_in() and coalesce(d ->> 'dealerUid' = app.uid(), false))
    or (app.is_distributor() and coalesce(d ->> 'distributorUid' = app.uid(), false))
$$;

create or replace function rules.dealer_orders_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_super_admin()
    when 'create' then
      app.is_signed_in() and app.caller_role() = 'dealer'
      and n ->> 'dealerUid' = app.uid()
      and app.has_only(app.keys(n), array['orderId', 'dealerUid', 'dealerEmail', 'dealerName', 'lines', 'notes', 'status',
                                          'distributorUid', 'distributorName', 'createdAt', 'updatedAt'])
      and app.new_order_lines_ok(n)
      and ((coalesce(app.me() ->> 'distributionType', '') = 'underDistributor'
            and coalesce(n -> 'distributorUid', '""') = coalesce(app.me() -> 'distributorUid', '""'))
        or (coalesce(app.me() ->> 'distributionType', '') <> 'underDistributor'
            and coalesce(n -> 'distributorUid', '""') = '""'::jsonb))
    else
      (app.is_admin() and coalesce(o ->> 'distributorUid', '') = '' and app.seller_order_update_ok(o, n, o ->> 'dealerUid'))
      or (app.is_admin() and coalesce(o ->> 'distributorUid', '') <> '' and app.seller_order_update_ok(o, n, ''))
      or (app.is_distributor() and coalesce(o ->> 'distributorUid', '') = app.uid() and app.seller_order_update_ok(o, n, ''))
      or (app.is_signed_in() and o ->> 'dealerUid' = app.uid() and app.buyer_cancel_ok(o, n))
  end, false)
$$;

create or replace function rules.distributor_orders_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'distributorUid' = app.uid(), false))
$$;

create or replace function rules.distributor_orders_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_super_admin()
    when 'create' then
      app.is_distributor() and n ->> 'distributorUid' = app.uid()
      and app.has_only(app.keys(n), array['orderId', 'distributorUid', 'distributorEmail', 'distributorName', 'lines', 'notes',
                                          'status', 'createdAt', 'updatedAt'])
      and app.new_order_lines_ok(n)
    else
      (app.is_admin() and app.seller_order_update_ok(o, n, o ->> 'distributorUid'))
      or (app.is_distributor() and o ->> 'distributorUid' = app.uid() and app.buyer_cancel_ok(o, n))
  end, false)
$$;

-- ---------------------------------------------------------------------------
-- Product registrations
-- ---------------------------------------------------------------------------

create or replace function rules.product_registrations_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_signed_in() or (app.is_customer() and coalesce(d ->> 'customerPhone' = app.my_phone(), false))
$$;

create or replace function rules.product_registrations_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'create' then
      (app.is_admin()
        or (app.is_signed_in() and n ->> 'dealerUid' = app.uid())
        or (n ->> 'source' = 'public-site'
            and app.has_all(app.keys(n), array['registrationId', 'customerName', 'customerPhone', 'product', 'createdAt'])
            and app.is_string(n -> 'customerPhone') and (n ->> 'customerPhone') ~ '^[6-9][0-9]{9}$'))
      and not (n ? 'serialCheck')
    else app.is_admin()
      or (app.is_signed_in() and o ->> 'dealerUid' = app.uid()
          and not app.has_any(app.affected_keys(o, n), array['warrantyMonths', 'purchaseDate', 'serialNumber', 'dealerUid',
                                                               'registrationId', 'createdAt', 'serialCheck']))
  end, false)
$$;

-- ---------------------------------------------------------------------------
-- Website tickets, public status, close codes
-- ---------------------------------------------------------------------------

create or replace function rules.public_service_requests_get(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_signed_in() or (app.is_customer() and coalesce(d ->> 'customerPhone' = app.my_phone(), false))
$$;
create or replace function rules.public_service_requests_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin() or app.in_my_area(d -> 'district')
    or (app.is_customer() and coalesce(d ->> 'customerPhone' = app.my_phone(), false))
$$;

create or replace function rules.public_service_requests_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'create' then
      id = n ->> 'requestId'
      and app.has_all(app.keys(n), array['requestId', 'customerName', 'customerPhone', 'status', 'createdAt'])
      and app.is_string(n -> 'customerPhone') and (n ->> 'customerPhone') ~ '^[6-9][0-9]{9}$'
      and n ->> 'status' = 'new'
      and coalesce(n ->> 'source', '') = 'public-site'
      and app.is_string(n -> 'customerName') and app.size(n -> 'customerName') between 1 and 100
      and app.size(coalesce(n -> 'address', '""')) <= 300
      and app.size(coalesce(n -> 'issueDescription', '""')) <= 1000
      and app.is_string(coalesce(n -> 'pincode', '""')) and coalesce(n ->> 'pincode', '') ~ '^([0-9]{6})?$'
      and not app.has_any(app.keys(n), array['intakeWarranty', 'possibleDuplicateOf', 'warrantyStatus', 'routing',
                                             'serviceCenterUid', 'serviceCenterName'])
    else app.is_admin()
      or (app.in_my_area(o -> 'district') and (n -> 'district') is not distinct from (o -> 'district')
          and app.has_only(app.affected_keys(o, n), array['status', 'serviceCenterUid', 'serviceCenterName', 'technicianUid',
                                                          'technicianName', 'routing', 'updatedAt']))
  end, false)
$$;

create or replace function rules.public_ticket_status_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_signed_in() or (app.is_customer() and coalesce(d ->> 'customerPhone' = app.my_phone(), false))
$$;
create or replace function rules.public_ticket_status_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select case op when 'delete' then app.is_admin() else app.is_admin() or app.is_staff() or app.is_area_manager() end
$$;

create or replace function rules.close_codes_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_customer() and coalesce(d ->> 'customerPhone' = app.my_phone(), false) $$;
create or replace function rules.close_codes_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

do $$ begin
  perform app.attach_read_policy(c) from unnest(array['serviceJobs', 'centerRequests', 'centerTechnicians', 'dealerCustomers',
    'dealerSales', 'distributorCustomers', 'distributorSales', 'distributorProductRegistrations', 'distributorEnquiries',
    'dealerOrders', 'distributorOrders', 'productRegistrations', 'publicServiceRequests', 'publicTicketStatus', 'closeCodes']) c;
end $$;
