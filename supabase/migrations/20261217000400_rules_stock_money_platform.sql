-- Ported from firestore.rules: customer-facing mirrors, feedback, price lists,
-- catalogue, claims, stock, spares, returns, rates, wallet, RMA, brand
-- returns, notifications, payments, settings, trade accounts, audit,
-- approvals, website masters, SLA, service center profiles and timelines.
-- `o` = stored document (null on create), `n` = after the write.

-- Read-only to browsers / server-written collections.
create or replace function rules.message_log_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.message_log_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

create or replace function rules.customer_tracking_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() or (app.is_customer() and coalesce(d ->> 'customerPhone' = app.my_phone(), false)) $$;
create or replace function rules.customer_tracking_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

create or replace function rules.support_tickets_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_customer() and coalesce(d ->> 'customerPhone' = app.my_phone(), false)) $$;
create or replace function rules.support_tickets_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

-- serviceFeedback: a customer rates a finished ticket once.
create or replace function rules.service_feedback_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin() or (app.is_signed_in() and (coalesce(d ->> 'serviceCenterUid' = app.uid(), false)
                                                    or coalesce(d ->> 'technicianUid' = app.uid(), false)))
$$;
create or replace function rules.service_feedback_get(id text, d jsonb) returns boolean
language sql stable as $$
  select rules.service_feedback_read(id, d)
    or (app.is_customer() and (d is null or coalesce(d ->> 'customerPhone' = app.my_phone(), false)))
$$;
create or replace function rules.service_feedback_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'update' then false
    else app.has_only(app.keys(n), array['ticketId', 'customerPhone', 'rating', 'comment', 'createdAt'])
      and n ->> 'ticketId' = id
      and app.is_int(n -> 'rating') and app.num(n -> 'rating') between 1 and 5
      and app.is_string(coalesce(n -> 'comment', '""')) and app.size(coalesce(n -> 'comment', '""')) <= 500
      and app.is_string(n -> 'customerPhone')
      and n -> 'createdAt' = app.now_ts()
      and app.doc_exists('publicTicketStatus', id)
      and app.doc('publicTicketStatus', id) ->> 'status' in ('completed', 'verification', 'closed')
      and app.doc('publicTicketStatus', id) -> 'customerPhone' = n -> 'customerPhone'
  end, false)
$$;

-- priceLists
create or replace function rules.price_lists_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or (app.is_signed_in() and (coalesce(d ->> 'buyer' = app.uid(), false) or coalesce(d ->> 'seller' = app.uid(), false)))
    or (app.is_signed_in() and coalesce(d ->> 'seller' = 'company' and d ->> 'buyer' = 'default-dealer' and app.caller_role() = 'dealer', false))
    or (app.is_distributor() and coalesce(d ->> 'seller' = 'company' and d ->> 'buyer' = 'default-distributor', false))
    or (app.is_signed_in() and coalesce(d ->> 'buyer' = 'default' and app.caller_role() = 'dealer'
                                        and coalesce(app.me() ->> 'distributorUid', '') = d ->> 'seller', false))
$$;
create or replace function rules.price_lists_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then (app.is_super_admin() and o ->> 'seller' = 'company')
      or (app.is_distributor() and o ->> 'seller' = app.uid())
    else app.has_only(app.keys(n), array['seller', 'buyer', 'modelId', 'price', 'updatedAt', 'updatedBy'])
      and app.is_number(n -> 'price') and app.num(n -> 'price') between 0 and 100000000
      and app.is_string(n -> 'seller') and app.is_string(n -> 'buyer') and app.is_string(n -> 'modelId')
      and id = (n ->> 'seller') || '_' || (n ->> 'buyer') || '_' || (n ->> 'modelId')
      and (o is null or (o -> 'seller' = n -> 'seller' and o -> 'buyer' = n -> 'buyer'))
      and ((app.is_super_admin() and n ->> 'seller' = 'company'
            and (n ->> 'buyer' in ('default-dealer', 'default-distributor')
                 or app.doc('users', n ->> 'buyer') ->> 'role' in ('dealer', 'distributor')))
        or (app.is_distributor() and n ->> 'seller' = app.uid()
            and (n ->> 'buyer' = 'default'
                 or (app.doc('users', n ->> 'buyer') ->> 'role' = 'dealer'
                     and coalesce(app.doc('users', n ->> 'buyer') ->> 'distributorUid', '') = app.uid()))))
  end, false)
$$;

create or replace function rules.dealer_enquiries_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.owned_read(d, 'dealerUid') $$;
create or replace function rules.dealer_enquiries_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.owned_write(op, o, n, 'dealerUid') $$;

-- Public catalogue: anyone reads, admins write.
do $$
declare t text;
begin
  foreach t in array array['products', 'product_categories', 'product_models', 'warranty_plans', 'product_attributes', 'pincodes'] loop
    execute format('create or replace function rules.%I(id text, d jsonb) returns boolean language sql stable as $f$ select true $f$', t || '_read');
    execute format('create or replace function rules.%I(op text, id text, o jsonb, n jsonb) returns boolean language sql stable as $f$ select app.is_admin() $f$', t || '_write');
  end loop;
end $$;

create or replace function rules.category_history_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() $$;
create or replace function rules.category_history_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select op = 'create' and app.is_admin() $$;

-- claims: submit, verify, reject, settle.
create or replace function rules.claims_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'claimantUid' = app.uid(), false)) $$;
create or replace function rules.claims_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then false
    when 'create' then
      app.is_signed_in()
      and coalesce(n ->> 'status', '') = 'submitted'
      and (coalesce(n -> 'amount', 'null'::jsonb) = 'null'::jsonb
           or (app.is_number(n -> 'amount') and app.num(n -> 'amount') between 0 and 10000000))
      and not app.has_any(app.keys(n), array['claimCheck', 'lock', 'history', 'approvedAmount', 'verifiedByUid', 'verifiedAt',
           'rejectReason', 'rejectedByUid', 'paidAt', 'paidByUid', 'paymentMethod', 'paymentRef', 'paidDate'])
      and (app.is_admin()
        or (n ->> 'claimantUid' = app.uid()
            and n ->> 'claimantType' = app.caller_role()
            and app.is_number(n -> 'amount') and app.num(n -> 'amount') > 0
            and ((app.is_list(n -> 'walletTxnIds') and app.size(n -> 'walletTxnIds') between 1 and 50)
              or (app.is_list(n -> 'ticketIds') and app.size(n -> 'ticketIds') between 1 and 50)
              or (coalesce(n ->> 'claimType', '') in ('travel', 'local_purchase', 'tools', 'other')
                  and app.is_string(coalesce(n -> 'attachmentUrl', '""')) and app.size(coalesce(n -> 'attachmentUrl', '""')) > 10))))
    else
      (app.is_admin() and o ->> 'status' = 'submitted' and n ->> 'status' = 'verified'
        and (coalesce(o -> 'lock' ->> 'status', '') in ('locked', 'manual') or (not (o ? 'lock') and o ? 'claimCheck'))
        and app.is_number(n -> 'approvedAmount') and app.num(n -> 'approvedAmount') > 0
        and (coalesce(o -> 'amount', 'null'::jsonb) = 'null'::jsonb or app.num(n -> 'approvedAmount') <= app.num(o -> 'amount'))
        and (coalesce(o -> 'lock' ->> 'status', '') <> 'locked' or app.num(n -> 'approvedAmount') <= app.num(o -> 'claimCheck' -> 'verified'))
        and n ->> 'verifiedByUid' = app.uid()
        and n -> 'verifiedAt' = app.now_ts()
        and app.has_only(app.affected_keys(o, n), array['status', 'approvedAmount', 'verifiedByUid', 'verifiedByEmail', 'verifiedAt', 'verifyNote', 'updatedAt']))
      or (app.is_admin() and o ->> 'status' in ('submitted', 'verified') and n ->> 'status' = 'rejected'
        and app.is_string(n -> 'rejectReason') and app.size(n -> 'rejectReason') >= 3
        and n ->> 'rejectedByUid' = app.uid()
        and app.has_only(app.affected_keys(o, n), array['status', 'rejectReason', 'rejectedByUid', 'rejectedAt', 'updatedAt']))
      or (app.is_super_admin() and o ->> 'status' = 'verified' and n ->> 'status' = 'settled'
        and coalesce(o ->> 'verifiedByUid', '') <> app.uid()
        and n ->> 'paidByUid' = app.uid()
        and n -> 'paidAt' = app.now_ts()
        and app.is_string(n -> 'paymentMethod') and app.size(n -> 'paymentMethod') > 0
        and app.has_only(app.affected_keys(o, n), array['status', 'paidByUid', 'paidByEmail', 'paidAt', 'paymentMethod', 'paymentRef', 'paidDate', 'updatedAt']))
  end, false)
$$;

-- inventory (spares). The stock movement named by lastMoveId is read after
-- the whole batch (Firestore getAfter), see app.doc_batch.
create or replace function rules.inventory_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or (coalesce(d ->> 'location', '') = 'servicecenter' and app.center_in_my_area(d -> 'serviceCenterUid'))
    or (app.is_signed_in() and coalesce(d ->> 'location' = 'technician' and d ->> 'technicianUid' = app.uid(), false))
    or (app.is_signed_in() and coalesce(d ->> 'location' = 'servicecenter' and d ->> 'serviceCenterUid' = app.uid(), false))
$$;
create or replace function rules.inventory_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    else app.is_admin()
      and app.is_int(coalesce(n -> 'quantity', '0')) and app.num(coalesce(n -> 'quantity', '0')) >= 0
      and (app.is_super_admin() or o is null or o ->> 'location' <> 'warehouse'
        or app.num(n -> 'quantity') >= app.num(coalesce(o -> 'quantity', '0'))
        or (app.is_string(coalesce(n -> 'lastMoveId', '""')) and coalesce(n ->> 'lastMoveId', '') <> ''
            and app.doc('stockMovements', n ->> 'lastMoveId') ->> 'type' = 'transfer'
            and coalesce(app.doc('stockMovements', n ->> 'lastMoveId') ->> 'sourceRequestId', '') <> ''
            and app.num(app.doc('stockMovements', n ->> 'lastMoveId') -> 'quantity')
                = app.num(coalesce(o -> 'quantity', '0')) - app.num(n -> 'quantity')))
  end, false)
$$;

create or replace function rules.technician_availability_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() or app.is_area_manager() $$;
create or replace function rules.technician_availability_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then false
    when 'create' then app.is_admin() or (app.is_signed_in() and app.uid() = id and not (n ? 'suspended'))
    else app.is_admin() or (app.is_signed_in() and app.uid() = id and not app.has_any(app.affected_keys(o, n), array['suspended']))
  end, false)
$$;

create or replace function rules.spare_parts_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() or app.is_area_manager() $$;
create or replace function rules.spare_parts_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select case op when 'update' then app.is_super_admin() or (app.is_admin() and not app.has_any(app.affected_keys(o, n), array['price']))
                 else app.is_admin() end
$$;

create or replace function rules.serial_numbers_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() $$;
create or replace function rules.serial_numbers_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;

create or replace function rules.stock_movements_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or (app.is_signed_in() and (coalesce(d ->> 'technicianUid' = app.uid(), false) or coalesce(d ->> 'serviceCenterUid' = app.uid(), false)))
$$;
create or replace function rules.stock_movements_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op when 'create' then app.is_admin() and n -> 'createdAt' = app.now_ts() else app.is_super_admin() end, false)
$$;

create or replace function rules.stock_ops_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'byUid' = app.uid(), false)) $$;
create or replace function rules.stock_ops_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then false
    when 'create' then
      app.is_signed_in() and app.caller_role() in ('servicecenter', 'technician')
      and n ->> 'byUid' = app.uid()
      and n ->> 'status' = 'pending'
      and n -> 'createdAt' = app.now_ts()
      and n ->> 'type' in ('consume', 'transfer_to_technician', 'draw_from_center', 'remove', 'send_back', 'add_request')
      and app.has_only(app.keys(n), array['type', 'byUid', 'byEmail', 'lines', 'job', 'techUid', 'reason', 'spareRequestId', 'status', 'createdAt'])
      and app.is_list(n -> 'lines') and app.size(n -> 'lines') between 1 and 20
      and app.is_string(coalesce(n -> 'reason', '""')) and app.size(coalesce(n -> 'reason', '""')) <= 300
    else app.is_admin()
      and o ->> 'status' = 'awaiting_approval'
      and n ->> 'status' in ('approved', 'declined')
      and n ->> 'decidedByUid' = app.uid()
      and app.has_only(app.affected_keys(o, n), array['status', 'decidedByUid', 'decidedByEmail', 'decidedAt', 'decisionNote'])
  end, false)
$$;

-- spareRequests
create or replace function app.spare_job_tech_is_me(d jsonb) returns boolean
language sql stable as $$
  select coalesce(d ->> 'sourceJobCollection' = 'centerRequests'
    and app.doc('centerRequests', d ->> 'sourceJobId') ->> 'technicianUid' = app.uid(), false)
$$;
create or replace function rules.spare_requests_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or app.center_in_my_area(coalesce(d -> 'requestedByUid', '""'))
    or (app.is_signed_in() and coalesce(d ->> 'requestedByUid' = app.uid(), false))
    or (app.is_signed_in() and app.spare_job_tech_is_me(d))
$$;
create or replace function rules.spare_requests_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'create' then
      (app.is_admin() and not app.has_any(app.keys(n), array['stockCheck']))
      or (app.is_signed_in() and n ->> 'requestedByUid' = app.uid()
          and coalesce(n ->> 'status', '') in ('new', 'fulfilled_by_center')
          and not app.has_any(app.keys(n), array['transport', 'dispatchedQty', 'receivedAt', 'consumedAt', 'consumedQty',
                                                 'pipelineRejected', 'possibleDuplicateOf', 'idCheck'])
          and app.is_number(n -> 'quantity') and app.num(n -> 'quantity') between 1 and 1000)
    else
      (app.is_admin() and not app.has_any(app.affected_keys(o, n), array['stockCheck']))
      or (app.is_staff() and o ->> 'requestedByUid' = app.uid()
          and o ->> 'status' in ('dispatched', 'intransit')
          and n ->> 'status' = 'received'
          and app.has_only(app.affected_keys(o, n), array['status', 'receivedAt', 'updatedAt']))
      or (app.is_signed_in() and o ->> 'status' in ('received', 'fulfilled_by_center')
          and not (o ? 'consumedAt')
          and app.has_only(app.affected_keys(o, n), array['consumedAt', 'consumedQty', 'updatedAt'])
          and (o ->> 'requestedByUid' = app.uid() or app.spare_job_tech_is_me(o)))
  end, false)
$$;

create or replace function rules.local_purchases_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.local_purchases_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;

create or replace function rules.returns_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or (app.is_signed_in() and (coalesce(d ->> 'serviceCenterUid' = app.uid(), false) or coalesce(d ->> 'technicianUid' = app.uid(), false)))
$$;
create or replace function rules.returns_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'update' then app.is_admin()
      or (app.is_signed_in() and o ->> 'serviceCenterUid' = app.uid()
          and o ->> 'status' in ('sent_to_center', 'awaiting_return')
          and n ->> 'status' = 'requested'
          and app.has_only(app.affected_keys(o, n), array['status', 'updatedAt', 'batch']))
    else app.is_admin()
  end, false)
$$;

create or replace function rules.service_charge_rates_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or coalesce(d ->> 'kind', '') = 'brand_payer'
    or (app.is_signed_in() and coalesce(d ->> 'scope' = 'default', false))
    or (app.is_signed_in() and coalesce(d ->> 'scope' = 'center' and d ->> 'serviceCenterUid' = app.uid(), false))
$$;
create or replace function rules.service_charge_rates_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;

create or replace function rules.wallet_transactions_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'technicianUid' = app.uid(), false)) $$;
create or replace function rules.wallet_transactions_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select op <> 'update' and app.is_admin() $$;

-- rmaRequests
create or replace function rules.rma_requests_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.rma_requests_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then false
    when 'create' then app.is_admin() and n ->> 'status' = 'requested'
      and not app.has_any(app.keys(n), array['replacementSerial', 'dispatch', 'history', 'rmaRejected', 'dispatchProcessedFor',
           'defectiveUnitId', 'defectiveReceivedAt', 'replacementRegistrationId', 'warrantyCarried', 'brandReturnId'])
    else app.is_admin() and (
      (o ->> 'status' = 'requested' and n ->> 'status' = 'approved'
        and app.is_string(n -> 'modelId') and app.size(n -> 'modelId') > 0
        and n ->> 'approvedByUid' = app.uid()
        and app.has_only(app.affected_keys(o, n), array['status', 'modelId', 'modelLabel', 'approvedByUid', 'approvedByEmail', 'approvedAt', 'approveNote', 'updatedAt']))
      or (o ->> 'status' in ('requested', 'approved') and n ->> 'status' = 'rejected'
        and app.is_string(n -> 'rejectReason') and app.size(n -> 'rejectReason') >= 3
        and app.has_only(app.affected_keys(o, n), array['status', 'rejectReason', 'rejectedByUid', 'updatedAt']))
      or (o ->> 'status' = 'approved' and n ->> 'status' = 'approved'
        and app.has_only(app.affected_keys(o, n), array['dispatchRequest', 'updatedAt'])
        and n -> 'dispatchRequest' ->> 'byUid' = app.uid()
        and n -> 'dispatchRequest' -> 'requestedAt' = app.now_ts())
      or (o ->> 'status' = 'replacement_dispatched' and n ->> 'status' = 'replacement_dispatched'
        and app.has_only(app.affected_keys(o, n), array['receiveRequest', 'updatedAt'])
        and n -> 'receiveRequest' ->> 'byUid' = app.uid()
        and n -> 'receiveRequest' -> 'requestedAt' = app.now_ts()))
  end, false)
$$;

create or replace function rules.brand_returns_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.brand_returns_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then false
    when 'create' then app.is_admin()
      and n ->> 'status' = 'pending'
      and app.has_only(app.keys(n), array['brand', 'unitSerials', 'spareReturnIds', 'courier', 'docket', 'sentOn', 'notes',
                                          'createdByUid', 'createdByEmail', 'createdAt', 'status'])
      and app.is_list(n -> 'unitSerials') and app.is_list(n -> 'spareReturnIds')
      and app.size(n -> 'unitSerials') + app.size(n -> 'spareReturnIds') between 1 and 300
      and n ->> 'createdByUid' = app.uid()
      and n -> 'createdAt' = app.now_ts()
    else app.is_admin()
      and o ->> 'status' = 'sent'
      and app.has_only(app.affected_keys(o, n), array['creditNotes', 'status', 'closedNote', 'closedByUid', 'updatedAt'])
      and app.is_list(coalesce(n -> 'creditNotes', '[]'))
      and n ->> 'status' in ('sent', 'closed')
  end, false)
$$;

create or replace function rules.message_templates_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() $$;
create or replace function rules.message_templates_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;

-- notifications
create or replace function rules.notifications_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_signed_in() and (app.is_admin()
    or coalesce(d ->> 'recipientType' = 'uid' and d ->> 'recipientValue' = app.uid(), false)
    or coalesce(d ->> 'recipientType' = 'role' and d ->> 'recipientValue' = app.caller_role(), false))
$$;
create or replace function rules.notifications_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'update' then rules.notifications_read(id, o)
    else app.has_all(app.keys(n), array['recipientType', 'recipientValue', 'title', 'message', 'read', 'createdAt'])
      and app.is_string(n -> 'title') and app.size(n -> 'title') <= 200
      and app.is_string(n -> 'message') and app.size(n -> 'message') <= 2000
      and (app.is_signed_in()
        or (n ->> 'recipientType' = 'role' and n ->> 'recipientValue' = 'superadmin' and n -> 'read' = 'false'::jsonb))
  end, false)
$$;

create or replace function rules.payments_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.payments_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select case op when 'create' then app.is_admin() and coalesce(n ->> 'sourceType', '') <> 'claim'
                 else app.is_super_admin() and coalesce(o ->> 'sourceType', '') <> 'claim' end
$$;

create or replace function rules.settings_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() $$;
create or replace function rules.settings_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() and (id <> 'companyProfile' or app.is_super_admin()) $$;

-- Dealer/distributor stock and money (written by the server only).
create or replace function rules.product_stock_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_distributor() and coalesce(d ->> 'location' = 'dist_' || app.uid(), false)) $$;
create or replace function rules.product_stock_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

create or replace function rules.unit_serials_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin()
    or (app.is_signed_in() and coalesce(d ->> 'soldToUid', '') = app.uid())
    or (app.is_distributor() and coalesce(d ->> 'location' = 'dist_' || app.uid(), false))
$$;
create or replace function rules.unit_serials_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

create or replace function rules.product_movements_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.product_movements_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

create or replace function rules.stock_receipts_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.stock_receipts_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(op = 'create' and app.is_admin()
    and app.has_only(app.keys(n), array['modelId', 'modelLabel', 'serials', 'supplier', 'invoiceRef', 'receivedOn', 'notes',
                                        'createdByUid', 'createdByEmail', 'createdAt', 'brandReturnId'])
    and app.is_string(n -> 'modelId')
    and app.is_list(n -> 'serials') and app.size(n -> 'serials') between 1 and 400
    and n ->> 'createdByUid' = app.uid()
    and n -> 'createdAt' = app.now_ts(), false)
$$;

create or replace function rules.trade_accounts_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and app.uid() = id) $$;
create or replace function rules.trade_accounts_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(op in ('create', 'update') and app.is_super_admin()
    and case op when 'create' then app.has_only(app.keys(n), array['creditLimit', 'paymentTermsDays', 'stateCode', 'notes', 'updatedAt', 'updatedBy'])
                else app.has_only(app.affected_keys(o, n), array['creditLimit', 'paymentTermsDays', 'stateCode', 'notes', 'updatedAt', 'updatedBy']) end
    and app.is_number(coalesce(n -> 'creditLimit', '0')) and app.num(coalesce(n -> 'creditLimit', '0')) between 0 and 1000000000
    and app.is_int(coalesce(n -> 'paymentTermsDays', '30')) and app.num(coalesce(n -> 'paymentTermsDays', '30')) between 0 and 365, false)
$$;

create or replace function rules.invoices_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'buyerUid' = app.uid(), false)) $$;
create or replace function rules.invoices_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

create or replace function rules.ledger_entries_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'accountUid' = app.uid(), false)) $$;
create or replace function rules.ledger_entries_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select false $$;

create or replace function rules.trade_payments_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'accountUid' = app.uid(), false)) $$;
create or replace function rules.trade_payments_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(op = 'create' and app.is_admin()
    and app.has_only(app.keys(n), array['accountUid', 'accountName', 'amount', 'mode', 'reference', 'receivedOn', 'notes',
                                        'recordedByUid', 'recordedByEmail', 'createdAt'])
    and app.is_string(n -> 'accountUid')
    and app.is_number(n -> 'amount') and app.num(n -> 'amount') > 0 and app.num(n -> 'amount') <= 1000000000
    and n ->> 'recordedByUid' = app.uid()
    and n -> 'createdAt' = app.now_ts()
    and app.doc_exists('users', n ->> 'accountUid'), false)
$$;

create or replace function rules.audit_logs_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;
create or replace function rules.audit_logs_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(op = 'create' and app.is_admin()
    and n ->> 'performedByUid' = app.uid()
    and n ->> 'performedBy' = app.claims() ->> 'email'
    and n -> 'createdAt' = app.now_ts()
    and coalesce(n ->> 'source', '') <> 'server', false)
$$;

-- changeRequests (maker-checker approvals)
create or replace function rules.change_requests_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'requestedByUid' = app.uid(), false)) $$;
create or replace function rules.change_requests_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_super_admin()
      or (app.is_signed_in() and o ->> 'requestedByUid' = app.uid() and o ->> 'status' = 'pending')
    when 'create' then
      app.is_signed_in()
      and n ->> 'requestedByUid' = app.uid()
      and n ->> 'status' = 'pending'
      and n -> 'createdAt' = app.now_ts()
      and app.is_map(n -> 'payload')
      and not app.has_any(app.keys(n), array['appliedAt', 'applyError', 'reviewedBy', 'reviewedByUid', 'reviewedAt', 'reviewNote'])
      and ((app.is_admin() and n ->> 'kind' = 'spare_price'
            and app.is_string(n -> 'targetId')
            and app.has_only(app.keys(n -> 'payload'), array['price'])
            and (coalesce(n -> 'payload' -> 'price', 'null'::jsonb) = 'null'::jsonb or app.is_number(n -> 'payload' -> 'price')))
        or (app.is_admin() and n ->> 'kind' = 'stock_reduction'
            and app.has_only(app.keys(n -> 'payload'), array['partId', 'qty', 'reason', 'mode'])
            and app.is_int(n -> 'payload' -> 'qty') and app.num(n -> 'payload' -> 'qty') >= 1)
        or (app.caller_role() = 'servicecenter' and n ->> 'kind' = 'center_rate'
            and app.has_only(app.keys(n -> 'payload'), array['rates'])
            and app.is_list(n -> 'payload' -> 'rates')
            and app.size(n -> 'payload' -> 'rates') between 1 and 200))
    else
      app.is_super_admin()
      and o ->> 'status' = 'pending'
      and n ->> 'status' in ('approved', 'rejected')
      and o ->> 'requestedByUid' <> app.uid()
      and n ->> 'reviewedByUid' = app.uid()
      and (app.has_only(app.affected_keys(o, n), array['status', 'reviewedBy', 'reviewedByUid', 'reviewedAt', 'reviewNote'])
        or (o ->> 'kind' = 'center_rate'
            and app.has_only(app.affected_keys(o, n), array['status', 'reviewedBy', 'reviewedByUid', 'reviewedAt', 'reviewNote', 'payload', 'decisions'])
            and app.has_only(app.keys(n -> 'payload'), array['rates'])
            and app.is_list(n -> 'payload' -> 'rates')
            and app.size(n -> 'payload' -> 'rates') <= 200
            and app.is_list(coalesce(n -> 'decisions', '[]'))
            and app.size(coalesce(n -> 'decisions', '[]')) <= 200))
  end, false)
$$;

create or replace function rules.bug_reports_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_admin() or (app.is_signed_in() and coalesce(d ->> 'reporterUid' = app.uid(), false)) $$;
create or replace function rules.bug_reports_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_super_admin()
    when 'update' then app.is_admin()
    else app.is_signed_in()
      and n ->> 'reporterUid' = app.uid()
      and n ->> 'status' = 'reported'
      and app.is_string(n -> 'title') and app.size(n -> 'title') between 1 and 200
      and app.size(coalesce(n -> 'description', '""')) <= 5000
  end, false)
$$;

create or replace function rules.public_locations_read(id text, d jsonb) returns boolean
language sql stable as $$ select true $$;
create or replace function rules.public_locations_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    else app.is_admin() and n ->> 'type' in ('servicecenter', 'store')
      and app.is_string(n -> 'name') and app.size(n -> 'name') between 1 and 120
  end, false)
$$;

create or replace function rules.sla_rules_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() or app.is_distributor() or app.is_area_manager() $$;
create or replace function rules.sla_rules_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$ select app.is_admin() $$;

create or replace function rules.sla_escalations_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin() or app.is_staff() or (app.is_distributor() and coalesce(d ->> 'distributorUid' = app.uid(), false))
$$;
create or replace function rules.sla_escalations_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op when 'create' then app.is_admin() or (app.is_distributor() and n ->> 'distributorUid' = app.uid())
                          else app.is_admin() end, false)
$$;

-- serviceCenterProfiles
create or replace function rules.service_center_profiles_read(id text, d jsonb) returns boolean
language sql stable as $$
  select app.is_admin() or app.in_my_area(d -> 'district') or (app.is_signed_in() and app.uid() = id)
$$;
create or replace function rules.service_center_profiles_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(case op
    when 'delete' then app.is_admin()
    when 'create' then
      (app.is_admin()
        or (app.is_signed_in() and app.uid() = id
            and not app.has_any(app.keys(n), array['status', 'brandAuthorizations', 'approval', 'documents'])))
      and not (n ? 'serviceCenterCode')
    else
      (app.in_my_area(o -> 'district')
        and app.has_only(app.affected_keys(o, n), array['status', 'approval', 'updatedAt']))
      or ((app.is_admin()
           or (app.is_signed_in() and app.uid() = id
               and not app.has_any(app.affected_keys(o, n), array['status', 'brandAuthorizations', 'approval'])))
          and coalesce(n -> 'serviceCenterCode', '""') = coalesce(o -> 'serviceCenterCode', '""'))
  end, false)
$$;

create or replace function rules.technician_timeline_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() $$;
create or replace function rules.technician_timeline_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(op = 'create' and (app.is_admin()
    or (app.is_signed_in() and app.doc('centerTechnicians', n ->> 'technicianDocId') ->> 'technicianUid' = app.uid())), false)
$$;

create or replace function rules.service_center_timeline_read(id text, d jsonb) returns boolean
language sql stable as $$ select app.is_staff() $$;
create or replace function rules.service_center_timeline_write(op text, id text, o jsonb, n jsonb) returns boolean
language sql stable as $$
  select coalesce(op = 'create' and (app.is_admin() or (app.is_signed_in() and n ->> 'centerDocId' = app.uid())), false)
$$;

do $$ begin
  perform app.attach_read_policy(c) from unnest(array['messageLog', 'customerTracking', 'supportTickets', 'serviceFeedback',
    'priceLists', 'dealerEnquiries', 'products', 'productCategories', 'productModels', 'warrantyPlans', 'productAttributes',
    'pincodes', 'categoryHistory', 'claims', 'inventory', 'technicianAvailability', 'spareParts', 'serialNumbers',
    'stockMovements', 'stockOps', 'spareRequests', 'localPurchases', 'returns', 'serviceChargeRates', 'walletTransactions',
    'rmaRequests', 'brandReturns', 'messageTemplates', 'notifications', 'payments', 'settings', 'productStock', 'unitSerials',
    'productMovements', 'stockReceipts', 'tradeAccounts', 'invoices', 'ledgerEntries', 'tradePayments', 'auditLogs',
    'changeRequests', 'bugReports', 'publicLocations', 'slaRules', 'slaEscalations', 'serviceCenterProfiles',
    'technicianTimeline', 'serviceCenterTimeline']) c;
end $$;
