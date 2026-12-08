-- owner 2026-12-08
-- Rollback-only smoke for migration 20261208100000_service_supplier_no_receipt.sql.
--
-- CHECKS ONLY: this file does not copy the migration. Run it after the
-- migration is applied in the same transaction, for example:
--   begin;
--   \i supabase/migrations/20261208100000_service_supplier_no_receipt.sql
--   \i supabase/tests/service_supplier_no_receipt_smoke.sql
--   rollback;
-- or on a database where the migration is already applied. The final
-- RAISE EXCEPTION aborts the transaction and the trailing ROLLBACK is a
-- safety net, so no fixture row or change persists.
begin;

do $$
declare
  v_exempt_supplier uuid := gen_random_uuid();
  v_normal_supplier uuid := gen_random_uuid();
  v_exempt_po uuid := gen_random_uuid();
  v_normal_po uuid := gen_random_uuid();
  v_exempt_receipt uuid;
  v_normal_receipt uuid;
  v_exempt_pr public.payment_requests%rowtype;
  v_normal_pr public.payment_requests%rowtype;
  v_exempt_receipts integer;
  v_normal_receipts integer;
  v_exempt_prs integer;
  v_normal_prs integer;
  v_guard_blocked boolean := false;
  v_summary jsonb;
begin
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

  insert into public.suppliers (id, name, stock_exempt)
  values
    (v_exempt_supplier, 'SMOKE NCC dịch vụ ' || left(v_exempt_supplier::text, 8), true),
    (v_normal_supplier, 'SMOKE NCC hàng hoá ' || left(v_normal_supplier::text, 8), false);

  insert into public.purchase_orders (id, po_number, supplier_id, total_amount, status, order_date)
  values
    (v_exempt_po, 'SMOKE-PO-SVC-' || left(v_exempt_po::text, 8), v_exempt_supplier, 500000, 'sent', current_date),
    (v_normal_po, 'SMOKE-PO-GOODS-' || left(v_normal_po::text, 8), v_normal_supplier, 700000, 'sent', current_date);

  insert into public.purchase_order_items (
    id, purchase_order_id, product_name, quantity, unit, unit_price, line_total
  )
  values
    (gen_random_uuid(), v_exempt_po, 'SMOKE phí vận chuyển dịch vụ', 1, 'lần', 500000, 500000),
    (gen_random_uuid(), v_normal_po, 'SMOKE hàng hoá', 10, 'kg', 70000, 700000);

  v_exempt_receipt := public.ensure_purchase_order_receipt_queue(v_exempt_po);
  v_normal_receipt := public.ensure_purchase_order_receipt_queue(v_normal_po);

  -- Run both a second time: the queue must stay idempotent.
  perform public.ensure_purchase_order_receipt_queue(v_exempt_po);

  select count(*) into v_exempt_receipts
  from public.goods_receipts
  where purchase_order_id = v_exempt_po;

  if v_exempt_receipts <> 0 or v_exempt_receipt is not null then
    raise exception 'SMOKE_RESULT FAIL exempt_created_receipt receipts=% return=%',
      v_exempt_receipts, v_exempt_receipt;
  end if;

  select count(*) into v_exempt_prs
  from public.payment_requests
  where purchase_order_id = v_exempt_po
    and status::text <> 'rejected';

  if v_exempt_prs <> 1 then
    raise exception 'SMOKE_RESULT FAIL exempt_request_count count=%', v_exempt_prs;
  end if;

  select * into v_exempt_pr
  from public.payment_requests
  where purchase_order_id = v_exempt_po
  order by created_at asc
  limit 1;

  if v_exempt_pr.requires_receipt is not false
     or v_exempt_pr.goods_receipt_id is not null
     or v_exempt_pr.no_receipt_reason is distinct from 'NCC dịch vụ — không nhập kho'
     or v_exempt_pr.stock_label_source is distinct from 'rule'
     or v_exempt_pr.title is distinct from 'Duyệt chi PO ' || (select po_number from public.purchase_orders where id = v_exempt_po)
  then
    raise exception 'SMOKE_RESULT FAIL exempt_request_shape %',
      jsonb_build_object(
        'requires_receipt', v_exempt_pr.requires_receipt,
        'goods_receipt_id', v_exempt_pr.goods_receipt_id,
        'no_receipt_reason', v_exempt_pr.no_receipt_reason,
        'stock_label_source', v_exempt_pr.stock_label_source,
        'title', v_exempt_pr.title
      );
  end if;

  select count(*) into v_normal_receipts
  from public.goods_receipts
  where purchase_order_id = v_normal_po;

  if v_normal_receipts <> 1 or v_normal_receipt is null then
    raise exception 'SMOKE_RESULT FAIL normal_receipt_count count=% return=%',
      v_normal_receipts, v_normal_receipt;
  end if;

  if not exists (
    select 1
    from public.goods_receipts
    where id = v_normal_receipt
      and status::text = 'confirmed'
  ) then
    raise exception 'SMOKE_RESULT FAIL normal_receipt_not_confirmed %', v_normal_receipt;
  end if;

  select count(*) into v_normal_prs
  from public.payment_requests
  where purchase_order_id = v_normal_po
    and status::text <> 'rejected';

  if v_normal_prs <> 1 then
    raise exception 'SMOKE_RESULT FAIL normal_request_count count=%', v_normal_prs;
  end if;

  select * into v_normal_pr
  from public.payment_requests
  where purchase_order_id = v_normal_po
  order by created_at asc
  limit 1;

  if v_normal_pr.requires_receipt is not true
     or v_normal_pr.goods_receipt_id is distinct from v_normal_receipt
  then
    raise exception 'SMOKE_RESULT FAIL normal_request_shape %',
      jsonb_build_object(
        'requires_receipt', v_normal_pr.requires_receipt,
        'goods_receipt_id', v_normal_pr.goods_receipt_id,
        'expected_goods_receipt_id', v_normal_receipt
      );
  end if;

  -- The guard must reject a PO-linked no-receipt request for a normal supplier.
  begin
    insert into public.payment_requests (
      request_number, title, supplier_id, purchase_order_id, total_amount,
      status, requires_receipt, no_receipt_reason
    ) values (
      'SMOKE-GUARD-' || left(gen_random_uuid()::text, 8),
      'SMOKE guard normal supplier',
      v_normal_supplier,
      v_normal_po,
      0,
      'pending',
      false,
      'NCC dịch vụ — không nhập kho'
    );
  exception when others then
    v_guard_blocked := sqlerrm like '%receipt_linked%';
    if not v_guard_blocked then
      raise exception 'SMOKE_RESULT FAIL guard_wrong_error %', sqlerrm;
    end if;
  end;

  if not v_guard_blocked then
    raise exception 'SMOKE_RESULT FAIL guard_allowed_non_exempt';
  end if;

  v_summary := jsonb_build_object(
    'exempt', jsonb_build_object(
      'supplier_id', v_exempt_supplier,
      'po_id', v_exempt_po,
      'goods_receipts', v_exempt_receipts,
      'payment_requests', v_exempt_prs,
      'requires_receipt', v_exempt_pr.requires_receipt,
      'no_receipt_reason', v_exempt_pr.no_receipt_reason,
      'goods_receipt_id', v_exempt_pr.goods_receipt_id,
      'stock_label_source', v_exempt_pr.stock_label_source
    ),
    'normal', jsonb_build_object(
      'supplier_id', v_normal_supplier,
      'po_id', v_normal_po,
      'goods_receipts', v_normal_receipts,
      'payment_requests', v_normal_prs,
      'requires_receipt', v_normal_pr.requires_receipt,
      'goods_receipt_id', v_normal_pr.goods_receipt_id,
      'receipt_status', (select status::text from public.goods_receipts where id = v_normal_receipt)
    ),
    'guard_blocked_non_exempt', v_guard_blocked,
    'status', 'PASS'
  );

  raise exception 'SMOKE_RESULT %', v_summary;
end;
$$;

rollback;
