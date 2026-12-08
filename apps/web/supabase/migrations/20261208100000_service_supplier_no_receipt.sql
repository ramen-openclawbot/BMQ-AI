-- owner 2026-12-08
-- NCC dịch vụ (Không nhập kho) — one migration for both server rules:
--   1) ensure_purchase_order_receipt_queue: a PO whose supplier has
--      stock_exempt = true creates no goods receipt. It creates or reuses the
--      single 'Duyệt chi PO <po_number>' payment request with
--      requires_receipt = false, no_receipt_reason =
--      'NCC dịch vụ — không nhập kho', goods_receipt_id = null and
--      stock_label_source = 'rule'. Behaviour for stock_exempt = false is the
--      same as the newest definition (20260817170000 Task6 wrapper).
--   2) set_payment_request_requires_receipt: a PO-linked request may switch to
--      không nhập kho only when its supplier is stock_exempt and its linked
--      goods receipt never posted stock (no inventory_batches and no
--      stock_location_moves). That receipt is then closed.
--
-- Re-syncing an exempt PO rewrites its own auto request from the PO (amount, items),
-- like the normal path does; it never touches requests of other POs.
-- This file is not applied by the task.

-- ---------------------------------------------------------------------------
-- 0. stock_label_source = 'rule' for the stock_exempt supplier rule.
-- ---------------------------------------------------------------------------
alter table public.payment_requests
  drop constraint if exists payment_requests_stock_label_source_check;
alter table public.payment_requests
  add constraint payment_requests_stock_label_source_check
  check (stock_label_source is null or stock_label_source in ('manual', 'jev', 'rule'));

comment on column public.payment_requests.stock_label_source is
  'Who set the whole-request stock label: manual (human), jev, or rule (NCC dịch vụ stock_exempt). Null means unlabelled / Jev suggestion only.';

-- ---------------------------------------------------------------------------
-- 0b. Detach an unposted goods receipt from its payment request.
-- ---------------------------------------------------------------------------
-- goods_receipt_status has only draft/confirmed/received (live checked
-- 2026-12-08), so a receipt is never cancelled or deleted here: it is detached
-- and keeps its history. A receipt that posted stock is never touched.
create or replace function public.close_empty_goods_receipt(p_receipt_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_finalized_at timestamptz;
begin
  select gr.status::text, gr.finalized_at
    into v_status, v_finalized_at
    from public.goods_receipts gr
   where gr.id = p_receipt_id
   for update;
  if not found then
    return 'missing';
  end if;

  -- Never touch a receipt that posted stock. Quantities on a confirmed receipt
  -- are pre-filled from the PO, so they are not evidence of posted stock.
  if v_status = 'received'
     or v_finalized_at is not null
     or exists (select 1 from public.inventory_batches b where b.goods_receipt_id = p_receipt_id)
     or exists (select 1 from public.stock_location_moves m where m.goods_receipt_id = p_receipt_id)
     or exists (select 1 from public.goods_receipt_auto_issues ai where ai.goods_receipt_id = p_receipt_id) then
    return 'skipped_has_stock';
  end if;

  if not exists (select 1 from public.payment_requests where goods_receipt_id = p_receipt_id)
     and (select payment_request_id from public.goods_receipts where id = p_receipt_id) is null then
    return 'already_detached';
  end if;

  -- goods_receipt_status has no cancelled label (draft/confirmed/received) and
  -- receipt lines carry guarded material evidence, so the receipt is kept and
  -- only detached. Warehouse queues already hide stock_exempt suppliers.
  update public.payment_requests
     set goods_receipt_id = null
   where goods_receipt_id = p_receipt_id;
  update public.goods_receipts
     set payment_request_id = null,
         notes = left(concat_ws(' | ', nullif(notes, ''), 'Đã tách khỏi duyệt chi: NCC dịch vụ, không nhập kho (2026-12-08).'), 2000),
         updated_at = now()
   where id = p_receipt_id;
  return 'detached';
end;
$$;

revoke all on function public.close_empty_goods_receipt(uuid) from public, anon, authenticated;
grant execute on function public.close_empty_goods_receipt(uuid) to service_role;

comment on function public.close_empty_goods_receipt(uuid) is
  'Tách phiếu nhập chưa nhập kho khỏi duyệt chi (NCC dịch vụ). Không xoá, không đổi trạng thái; bỏ qua phiếu đã received / finalized / có tồn.';

-- ---------------------------------------------------------------------------
-- 1. PO -> goods receipt/payable queue, with the stock_exempt branch.
--    Copied from 20260817170000_task6_procurement_material_controller.sql;
--    only the stock_exempt branch is new. The normal path is unchanged.
-- ---------------------------------------------------------------------------
create or replace function public.ensure_purchase_order_receipt_queue(p_purchase_order_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_purchase_order public.purchase_orders%rowtype;
  v_receipt_id uuid;
  v_receipt_number text;
  v_payable_id uuid;
  v_request_number text;
  v_gri_id uuid;
  v_pri_id uuid;
  v_supplier_exempt boolean := false;
  v_no_receipt_reason constant text := 'NCC dịch vụ — không nhập kho';
  v_open_receipt record;
  v_close_result text;
  v_payable_is_new boolean := false;
  poi record;
begin
  perform public.assert_procurement_materials_ready(p_purchase_order_id, 'purchase_order', auth.uid());

  select * into v_purchase_order from public.purchase_orders where id = p_purchase_order_id for update;
  if not found then raise exception 'Purchase order % not found', p_purchase_order_id; end if;

  -- NEW (2026-12-08): a stock_exempt supplier never gets a goods receipt.
  select coalesce(s.stock_exempt, false)
    into v_supplier_exempt
    from public.suppliers s
   where s.id = v_purchase_order.supplier_id;

  if coalesce(v_supplier_exempt, false) then
    -- Maestro 2026-12-08: a PO that already has a received / finalized /
    -- stock-carrying receipt is history. Leave it and its request untouched.
    select gr.id into v_receipt_id
      from public.goods_receipts gr
     where gr.purchase_order_id = p_purchase_order_id
       and (gr.status = 'received'
            or gr.finalized_at is not null
            or exists (select 1 from public.inventory_batches b where b.goods_receipt_id = gr.id)
            or exists (select 1 from public.stock_location_moves m where m.goods_receipt_id = gr.id))
     order by gr.created_at asc
     limit 1;
    if v_receipt_id is not null then
      return v_receipt_id;
    end if;

    -- A PO queued before the supplier became dịch vụ may still have a draft /
    -- confirmed empty receipt. Close it and detach it from the request before
    -- creating or reusing the no-receipt request. A stock-carrying receipt is
    -- never silently detached: the helper returns skipped_has_stock and this
    -- branch refuses the sync.
    for v_open_receipt in
      select gr.id
        from public.goods_receipts gr
       where gr.purchase_order_id = p_purchase_order_id
         and gr.status in ('draft', 'confirmed')
         and gr.finalized_at is null
       order by gr.created_at asc
    loop
      v_close_result := public.close_empty_goods_receipt(v_open_receipt.id);
      if v_close_result = 'skipped_has_stock' then
        raise exception 'receipt_linked: PO % has an open receipt % with stock',
          v_purchase_order.po_number, v_open_receipt.id
          using errcode = 'P0001';
      elsif v_close_result = 'missing' then
        raise exception 'PO % open receipt % disappeared during close',
          v_purchase_order.po_number, v_open_receipt.id
          using errcode = 'P0001';
      end if;

      update public.goods_receipts
         set payment_request_id = null,
             updated_at = now()
       where id = v_open_receipt.id;
    end loop;

    -- Reuse only the exact auto-created request. Never rewrite an unrelated
    -- manual deposit / rejected request of the same PO.
    select id into v_payable_id
      from public.payment_requests
     where purchase_order_id = p_purchase_order_id
       and title = 'Duyệt chi PO ' || v_purchase_order.po_number
     order by (status::text = 'rejected') asc, created_at asc
     limit 1
     for update;

    if v_payable_id is null then
      v_payable_is_new := true;
      v_request_number := 'PR-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
      insert into public.payment_requests(
        request_number, supplier_id, purchase_order_id, goods_receipt_id, title, description,
        total_amount, vat_amount, status, delivery_status, payment_status, payment_type,
        payment_method, image_url, created_by, notes,
        requires_receipt, no_receipt_reason, no_receipt_set_at, stock_label_source
      ) values (
        v_request_number, v_purchase_order.supplier_id, p_purchase_order_id, null,
        'Duyệt chi PO ' || v_purchase_order.po_number,
        'Dịch vụ KHÔNG nhập kho: ' || v_purchase_order.po_number || '. NCC dịch vụ nên khoản duyệt chi không cần phiếu nhập kho.',
        coalesce(v_purchase_order.total_amount, 0), coalesce(v_purchase_order.vat_amount, 0),
        'pending', 'pending', 'unpaid', 'new_order', 'bank_transfer',
        v_purchase_order.image_url, v_purchase_order.created_by,
        'Tự động tạo cùng PO cho NCC dịch vụ (không nhập kho).',
        false, v_no_receipt_reason, now(), 'rule'
      )
      returning id into v_payable_id;
    else
      update public.payment_requests
      set supplier_id = v_purchase_order.supplier_id,
          purchase_order_id = p_purchase_order_id,
          goods_receipt_id = null,
          title = 'Duyệt chi PO ' || v_purchase_order.po_number,
          description = 'Dịch vụ KHÔNG nhập kho: ' || v_purchase_order.po_number || '. NCC dịch vụ nên khoản duyệt chi không cần phiếu nhập kho.',
          total_amount = coalesce(v_purchase_order.total_amount, 0),
          vat_amount = coalesce(v_purchase_order.vat_amount, 0),
          status = case when status = 'rejected' then 'pending'::payment_request_status else status end,
          delivery_status = case when delivery_status = 'delivered' then delivery_status else 'pending'::delivery_status end,
          payment_status = coalesce(payment_status, 'unpaid'::payment_status),
          payment_type = coalesce(payment_type, 'new_order'::payment_type),
          payment_method = coalesce(payment_method, 'bank_transfer'::payment_method_type),
          image_url = coalesce(image_url, v_purchase_order.image_url),
          updated_at = now(),
          notes = 'Tự động tạo/cập nhật cùng PO cho NCC dịch vụ (không nhập kho).',
          -- A human decision (stock_label_source = manual) is never overwritten.
          requires_receipt = case when stock_label_source = 'manual' then requires_receipt else false end,
          no_receipt_reason = case when stock_label_source = 'manual' then no_receipt_reason else v_no_receipt_reason end,
          no_receipt_set_at = case when stock_label_source = 'manual' then no_receipt_set_at else coalesce(no_receipt_set_at, now()) end,
          stock_label_source = case when stock_label_source = 'manual' then stock_label_source else 'rule' end
      where id = v_payable_id;

    end if;

    -- Lines are written only for a new request; a reused request keeps its
    -- lines (they carry guarded material evidence).
    for poi in select * from public.purchase_order_items where purchase_order_id = p_purchase_order_id and v_payable_is_new order by created_at asc loop
      v_pri_id := gen_random_uuid();
      perform set_config('material_master.procurement_line_resolution', v_pri_id::text, true);
      insert into public.payment_request_items(
        id, payment_request_id, purchase_order_item_id, product_name, quantity, unit, unit_price, line_total, sku_id, notes,
        canonical_material_id, material_resolution_status, material_resolution_request_id, raw_product_name
      ) values (
        v_pri_id, v_payable_id, poi.id, poi.product_name, poi.quantity, poi.unit, poi.unit_price, coalesce(poi.line_total, poi.quantity * poi.unit_price), poi.sku_id,
        nullif(concat_ws('; ', 'PO item: ' || poi.id::text, poi.notes), ''),
        poi.canonical_material_id, poi.material_resolution_status, poi.material_resolution_request_id, coalesce(poi.raw_product_name, poi.product_name)
      );
      perform set_config('material_master.procurement_line_resolution', '', true);
    end loop;

    perform set_config('material_master.purchase_order_status_transition', p_purchase_order_id::text, true);
    update public.purchase_orders set status = case when status = 'draft' then 'sent'::purchase_order_status else status end, updated_at = now() where id = p_purchase_order_id;
    perform set_config('material_master.purchase_order_status_transition', '', true);
    return null;
  end if;

  select id into v_receipt_id from public.goods_receipts
  where purchase_order_id = p_purchase_order_id and status in ('draft', 'confirmed')
  order by created_at asc limit 1 for update;

  if v_receipt_id is null then
    v_receipt_number := public.generate_receipt_number();
    insert into public.goods_receipts(receipt_number, receipt_date, purchase_order_id, supplier_id, status, total_quantity, payable_status, variance_summary, notes)
    values (v_receipt_number, current_date, p_purchase_order_id, v_purchase_order.supplier_id, 'confirmed', 0, 'not_generated', '{}'::jsonb,
            'Tự động tạo phiếu chờ kế toán kho xác nhận từ PO; mặc định khớp PO, chỉ cập nhật thực tế khi có chênh lệch.')
    returning id into v_receipt_id;
  else
    update public.goods_receipts
    set status = case when status = 'draft' then 'confirmed'::public.goods_receipt_status else status end,
        notes = coalesce(nullif(notes, ''), 'Tự động tạo phiếu chờ kế toán kho xác nhận từ PO; mặc định khớp PO, chỉ cập nhật thực tế khi có chênh lệch.'),
        updated_at = now()
    where id = v_receipt_id;
  end if;

  if exists (select 1 from public.goods_receipts where id = v_receipt_id and status = 'confirmed') then
    delete from public.goods_receipt_items where goods_receipt_id = v_receipt_id;
    for poi in select * from public.purchase_order_items where purchase_order_id = p_purchase_order_id order by created_at asc loop
      v_gri_id := gen_random_uuid();
      perform set_config('material_master.goods_receipt_item_resolution', v_gri_id::text, true);
      insert into public.goods_receipt_items(
        id, goods_receipt_id, purchase_order_item_id, product_name, ordered_quantity, actual_quantity, quantity, unit, unit_price, sku_id, notes,
        canonical_material_id, material_resolution_status, material_resolution_request_id, raw_product_name
      ) values (
        v_gri_id, v_receipt_id, poi.id, poi.product_name, poi.quantity, null, 0, poi.unit, poi.unit_price, poi.sku_id,
        nullif(concat_ws('; ', 'Từ PO - mặc định thực nhận khớp số đặt nếu không có chênh lệch', poi.notes), ''),
        poi.canonical_material_id, poi.material_resolution_status, poi.material_resolution_request_id, coalesce(poi.raw_product_name, poi.product_name)
      );
      perform set_config('material_master.goods_receipt_item_resolution', '', true);
    end loop;
  end if;

  select id into v_payable_id from public.payment_requests
  where purchase_order_id = p_purchase_order_id and goods_receipt_id = v_receipt_id
  order by created_at asc limit 1 for update;

  if v_payable_id is null then
    select payment_request_id into v_payable_id from public.goods_receipts where id = v_receipt_id and payment_request_id is not null limit 1;
    if v_payable_id is not null then perform 1 from public.payment_requests where id = v_payable_id for update; end if;
  end if;

  if v_payable_id is null then
    v_request_number := 'PR-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
    insert into public.payment_requests(request_number, supplier_id, purchase_order_id, goods_receipt_id, title, description, total_amount, vat_amount, status, delivery_status, payment_status, payment_type, payment_method, image_url, created_by, notes)
    values (v_request_number, v_purchase_order.supplier_id, p_purchase_order_id, v_receipt_id, 'Duyệt chi PO ' || v_purchase_order.po_number,
            'Tạm tính từ PO ' || v_purchase_order.po_number || '. Kế toán kho xác nhận phiếu nhập; nếu phiếu giao hàng lệch PO thì công nợ cập nhật theo số thực nhận.',
            coalesce(v_purchase_order.total_amount, 0), coalesce(v_purchase_order.vat_amount, 0), 'pending', 'pending', 'unpaid', 'new_order', 'bank_transfer', v_purchase_order.image_url, v_purchase_order.created_by,
            'Tự động tạo cùng PO; chờ kế toán kho xác nhận nhập kho/công nợ.')
    returning id into v_payable_id;
  else
    update public.payment_requests
    set supplier_id = v_purchase_order.supplier_id,
        purchase_order_id = p_purchase_order_id,
        goods_receipt_id = v_receipt_id,
        title = 'Duyệt chi PO ' || v_purchase_order.po_number,
        description = 'Tạm tính/cập nhật từ PO ' || v_purchase_order.po_number || '. Kế toán kho xác nhận phiếu nhập; nếu phiếu giao hàng lệch PO thì công nợ cập nhật theo số thực nhận.',
        total_amount = coalesce(v_purchase_order.total_amount, 0),
        vat_amount = coalesce(v_purchase_order.vat_amount, 0),
        status = case when status = 'rejected' then 'pending'::payment_request_status else status end,
        delivery_status = case when delivery_status = 'delivered' then delivery_status else 'pending'::delivery_status end,
        payment_status = coalesce(payment_status, 'unpaid'::payment_status),
        payment_type = coalesce(payment_type, 'new_order'::payment_type),
        payment_method = coalesce(payment_method, 'bank_transfer'::payment_method_type),
        image_url = coalesce(image_url, v_purchase_order.image_url),
        updated_at = now(),
        notes = 'Tự động tạo/cập nhật cùng PO; chờ kế toán kho xác nhận nhập kho/công nợ.'
    where id = v_payable_id;
    delete from public.payment_request_items where payment_request_id = v_payable_id;
  end if;

  for poi in select * from public.purchase_order_items where purchase_order_id = p_purchase_order_id order by created_at asc loop
    v_pri_id := gen_random_uuid();
    perform set_config('material_master.procurement_line_resolution', v_pri_id::text, true);
    insert into public.payment_request_items(
      id, payment_request_id, purchase_order_item_id, product_name, quantity, unit, unit_price, line_total, sku_id, notes,
      canonical_material_id, material_resolution_status, material_resolution_request_id, raw_product_name
    ) values (
      v_pri_id, v_payable_id, poi.id, poi.product_name, poi.quantity, poi.unit, poi.unit_price, coalesce(poi.line_total, poi.quantity * poi.unit_price), poi.sku_id,
      nullif(concat_ws('; ', 'PO item: ' || poi.id::text, poi.notes), ''),
      poi.canonical_material_id, poi.material_resolution_status, poi.material_resolution_request_id, coalesce(poi.raw_product_name, poi.product_name)
    );
    perform set_config('material_master.procurement_line_resolution', '', true);
  end loop;

  update public.goods_receipts set payment_request_id = v_payable_id, updated_at = now() where id = v_receipt_id;
  perform set_config('material_master.purchase_order_status_transition', p_purchase_order_id::text, true);
  update public.purchase_orders set status = case when status = 'draft' then 'sent'::purchase_order_status else status end, updated_at = now() where id = p_purchase_order_id;
  perform set_config('material_master.purchase_order_status_transition', '', true);
  return v_receipt_id;
exception
  when unique_violation then
    select id into v_receipt_id from public.goods_receipts where purchase_order_id = p_purchase_order_id and status in ('draft','confirmed') order by created_at asc limit 1;
    if v_receipt_id is not null then return public.ensure_purchase_order_receipt_queue(p_purchase_order_id); end if;
    raise;
end;
$$;

grant execute on function public.ensure_purchase_order_receipt_queue(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Human toggle: allow the stock_exempt + empty-receipt path.
--    Copied from 20261103040000_payment_request_stock_label_jev.sql; only the
--    receipt_linked branch is relaxed. amount / status / payment_status are
--    never touched.
-- ---------------------------------------------------------------------------
create or replace function public.set_payment_request_requires_receipt(
  p_request_id uuid,
  p_requires_receipt boolean,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_requires boolean := coalesce(p_requires_receipt, true);
  v_reason text := btrim(coalesce(p_reason, ''));
  v_pr public.payment_requests%rowtype;
  v_prev_source text;
  v_prev_class text;
  v_prev_confidence numeric;
  v_human_class text;
  v_supplier_exempt boolean := false;
  v_close_result text;
begin
  if coalesce(public.material_master_jwt_role(), '') <> 'service_role' then
    if v_actor is null then raise exception 'authenticated actor required' using errcode = '42501'; end if;
  end if;
  if not (
    coalesce(public.material_master_jwt_role(), '') = 'service_role'
    or public.has_role(v_actor, 'owner')
    or public.has_module_permission(v_actor, 'payment_requests', 'edit')
  ) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  select * into v_pr
  from public.payment_requests
  where id = p_request_id
  for update;
  if not found then
    raise exception 'request_not_found' using errcode = 'P0002';
  end if;

  if v_pr.status::text = 'rejected' then
    raise exception 'invalid_status' using errcode = 'P0001',
      detail = format('current_status=%s', v_pr.status);
  end if;

  v_prev_source := v_pr.stock_label_source;
  v_prev_class := v_pr.stock_label_jev_class;
  v_prev_confidence := v_pr.stock_label_jev_confidence;

  if not v_requires then
    -- A request linked to a receipt but not to a PO keeps the old refusal.
    -- A PO-linked request may become không nhập kho only when the supplier is
    -- stock_exempt and its receipt never posted stock.
    if v_pr.purchase_order_id is null then
      if v_pr.goods_receipt_id is not null then
        raise exception 'receipt_linked' using errcode = 'P0001';
      end if;
    else
      select coalesce(s.stock_exempt, false)
        into v_supplier_exempt
        from public.suppliers s
       where s.id = v_pr.supplier_id;
      if not coalesce(v_supplier_exempt, false) then
        raise exception 'receipt_linked' using errcode = 'P0001';
      end if;

      if v_pr.goods_receipt_id is not null then
        if exists (select 1 from public.inventory_batches b where b.goods_receipt_id = v_pr.goods_receipt_id)
           or exists (select 1 from public.stock_location_moves m where m.goods_receipt_id = v_pr.goods_receipt_id) then
          raise exception 'receipt_linked' using errcode = 'P0001';
        end if;

        v_close_result := public.close_empty_goods_receipt(v_pr.goods_receipt_id);
        if v_close_result = 'skipped_has_stock' then
          raise exception 'receipt_linked' using errcode = 'P0001';
        end if;
      end if;
    end if;

    if length(v_reason) < 3 then
      raise exception 'reason_required' using errcode = '22023';
    end if;

    update public.payment_requests
    set requires_receipt = false,
        no_receipt_reason = v_reason,
        no_receipt_set_by = v_actor,
        no_receipt_set_at = now(),
        stock_label_source = 'manual',
        goods_receipt_id = null,
        updated_at = now()
    where id = p_request_id;
  else
    update public.payment_requests
    set requires_receipt = true,
        no_receipt_reason = null,
        no_receipt_set_by = null,
        no_receipt_set_at = null,
        stock_label_source = 'manual',
        updated_at = now()
    where id = p_request_id;
  end if;

  -- A human who changes Jev's class is the learning signal. Store it in the
  -- same per-request log, tagged so the daily counter never counts it.
  if v_prev_source = 'jev' then
    v_human_class := case when v_requires then 'stock' else 'non_stock' end;
    if v_prev_class is distinct from v_human_class then
      insert into public.payment_stock_label_jev_runs (
        request_id,
        class,
        confidence,
        reason,
        applied,
        skipped_reason,
        model
      ) values (
        p_request_id,
        v_human_class,
        v_prev_confidence,
        left(
          'Người đổi nhãn Jev: ' || coalesce(v_prev_class, '?') || ' → ' || v_human_class
          || case when length(v_reason) > 0 then ' — ' || v_reason else '' end,
          200
        ),
        false,
        'human_override',
        null
      );
    end if;
  end if;

  -- Existing audit_logs shape is (actor_id, action, target_id, metadata): it is
  -- compatible, so append one actor/time row there too.
  insert into public.audit_logs (actor_id, action, target_id, metadata)
  values (
    v_actor,
    'payment_request_requires_receipt_changed',
    p_request_id,
    jsonb_build_object(
      'requires_receipt', v_requires,
      'no_receipt_reason', case when v_requires then null else v_reason end,
      'stock_label_source', 'manual',
      'changed_at', now()
    )
  );

  return jsonb_build_object(
    'id', p_request_id,
    'requires_receipt', v_requires,
    'no_receipt_reason', case when v_requires then null else v_reason end
  );
end;
$$;

revoke all on function public.set_payment_request_requires_receipt(uuid, boolean, text) from public, anon;
grant execute on function public.set_payment_request_requires_receipt(uuid, boolean, text) to authenticated, service_role;

comment on function public.set_payment_request_requires_receipt(uuid, boolean, text) is
  'Owner / payment_requests edit RPC: locks one payment request, switches it to không nhập kho with a reason >= 3 chars (or back to requiring a receipt), refuses rejected requests (invalid_status) and non-stock_exempt PO-linked requests (receipt_linked), allows a stock_exempt PO-linked request only when its receipt has no inventory_batches / stock_location_moves and then closes that empty receipt, always marks stock_label_source = manual, logs a human_override feedback row when a Jev label changes class, appends an audit_logs row, and returns {id, requires_receipt, no_receipt_reason}.';

-- ---------------------------------------------------------------------------
-- 3. Payment-request guard triggers.
-- ---------------------------------------------------------------------------

-- 3a. A PO-linked không nhập kho request is accepted only for stock_exempt
--     suppliers. Copied from 20261011130000_finance_overpay_guard_and_flags.sql
--     and extended with the supplier invariant.
create or replace function public.guard_payment_request_po_total()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_check boolean := false;
  v_po_id uuid := new.purchase_order_id;
  v_po_number text;
  v_po_total numeric;
  v_allowance numeric;
  v_requested numeric;
  v_dup_request text;
begin
  -- Enforce only on the transition into a PO-linked no-receipt state. Later
  -- status / amount / receipt updates must stay possible even if the supplier
  -- is no longer stock_exempt, otherwise finance cannot approve or reject an
  -- existing rule-created request.
  if new.purchase_order_id is not null and new.requires_receipt is false then
    if tg_op = 'INSERT'
       or new.purchase_order_id is distinct from old.purchase_order_id
       or new.requires_receipt is distinct from old.requires_receipt
       or new.supplier_id is distinct from old.supplier_id then
      if not exists (
        select 1 from public.suppliers s
         where s.id = new.supplier_id
           and coalesce(s.stock_exempt, false)
      ) then
        raise exception 'receipt_linked: PO-linked không nhập kho chỉ áp dụng cho NCC dịch vụ (stock_exempt).'
          using errcode = 'P0001';
      end if;
    end if;
  end if;

  if tg_op = 'INSERT' then
    v_check := true;
  else
    -- Only a new phiếu, a changed PO / amount or a rejected -> open reopen is
    -- checked. Approving, rejecting or editing other fields is always allowed,
    -- even on an already over-limit phiếu, so accounting can still reject it.
    v_check :=
      new.purchase_order_id is distinct from old.purchase_order_id
      or coalesce(new.total_amount, 0) > coalesce(old.total_amount, 0)
      or (old.status::text = 'rejected' and new.status::text <> 'rejected');
  end if;

  -- One open phiếu per goods receipt: a readable error ahead of the partial
  -- unique index uq_payment_requests_goods_receipt_open (which stays the hard stop).
  if new.goods_receipt_id is not null
     and new.status::text <> 'rejected'
     and (tg_op = 'INSERT'
          or new.goods_receipt_id is distinct from old.goods_receipt_id
          or (old.status::text = 'rejected' and new.status::text <> 'rejected')) then
    select pr.request_number
      into v_dup_request
    from public.payment_requests pr
    where pr.goods_receipt_id = new.goods_receipt_id
      and pr.status::text <> 'rejected'
      and (tg_op = 'INSERT' or pr.id <> new.id)
    limit 1;
    if v_dup_request is not null then
      raise exception 'goods_receipt_already_requested: Phiếu nhập này đã có phiếu đề nghị chi % chưa bị từ chối.', v_dup_request
        using errcode = 'P0001';
    end if;
  end if;

  if not v_check then
    return new;
  end if;
  if new.status::text = 'rejected' or v_po_id is null then
    return new;
  end if;

  select po.po_number, po.total_amount
    into v_po_number, v_po_total
  from public.purchase_orders po
  where po.id = v_po_id
  for update;

  select coalesce(sum(a.extra_amount), 0)
    into v_allowance
  from public.purchase_order_overpay_allowances a
  where a.purchase_order_id = v_po_id;

  -- Total requested across every other non-rejected phiếu of the PO plus the
  -- amount being written on this one.
  select coalesce(sum(pr.total_amount), 0)
    into v_requested
  from public.payment_requests pr
  where pr.purchase_order_id = v_po_id
    and pr.status::text <> 'rejected'
    and (tg_op = 'INSERT' or pr.id <> new.id);

  v_requested := coalesce(v_requested, 0) + coalesce(new.total_amount, 0);

  if round(v_requested) > round(coalesce(v_po_total, 0) + coalesce(v_allowance, 0)) then
    raise exception 'po_over_requested: Tổng các phiếu đề nghị chi vượt giá trị PO % (PO % đ, ngoại lệ % đ, các phiếu khác % đ, phiếu này % đ). Kiểm tra phiếu tạo trùng, hoặc CEO mở ngoại lệ có lý do.',
      coalesce(v_po_number, v_po_id::text),
      to_char(round(coalesce(v_po_total, 0)), 'FM999G999G999G999'),
      to_char(round(coalesce(v_allowance, 0)), 'FM999G999G999G999'),
      to_char(round(coalesce(v_requested - coalesce(new.total_amount, 0), 0)), 'FM999G999G999G999'),
      to_char(round(coalesce(new.total_amount, 0)), 'FM999G999G999G999')
      using errcode = 'P0001',
            detail = format(
              'po_number=%s po_total=%s allowance=%s already_requested=%s this_amount=%s',
              coalesce(v_po_number, v_po_id::text),
              coalesce(v_po_total, 0),
              coalesce(v_allowance, 0),
              coalesce(v_requested - coalesce(new.total_amount, 0), 0),
              coalesce(new.total_amount, 0)
            );
  end if;

  return new;
end;
$$;

drop trigger if exists trg_guard_payment_request_po_total on public.payment_requests;
create trigger trg_guard_payment_request_po_total
before insert or update of purchase_order_id, total_amount, status, goods_receipt_id, requires_receipt, supplier_id
on public.payment_requests
for each row execute function public.guard_payment_request_po_total();

-- 3b. Do not mark a stock_exempt request delivered/invoiced from a receipt.
--     Copied from 20261102250000_pr_flags_from_finalized_receipt.sql.
create or replace function public.set_payment_request_flags_from_receipt()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.goods_receipt_id is not null
     and new.status::text <> 'rejected'
     and not exists (
       select 1 from public.suppliers s
        where s.id = new.supplier_id
          and coalesce(s.stock_exempt, false)
     )
     and exists (
       select 1 from public.goods_receipts gr
        where gr.id = new.goods_receipt_id and gr.finalized_at is not null
     ) then
    new.delivery_status := 'delivered';
    new.invoice_created := true;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_set_payment_request_flags_from_receipt on public.payment_requests;
create trigger trg_set_payment_request_flags_from_receipt
  before insert or update of goods_receipt_id on public.payment_requests
  for each row
  execute function public.set_payment_request_flags_from_receipt();

-- 3c. The delivery-image guard never asks a stock_exempt request for a receipt
--     image. Copied from 20261116100000_payment_unc_skip_delivery_image.sql.
create or replace function public.guard_payment_request_delivery_image()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_enabled boolean;
  v_receipt_number text;
  v_po_id uuid;
  v_image_url text;
  v_pay_before_delivery boolean;
begin
  -- Người duyệt đã tick "trả trước, chưa có phiếu giao hàng" cho phiếu này:
  -- bỏ qua kiểm tra ảnh cho lần duyệt đó.
  if new.skip_delivery_image_at is null
     and new.status::text = 'approved'
     and old.status::text is distinct from 'approved'
     and new.goods_receipt_id is not null
     and not exists (
       select 1 from public.suppliers s
        where s.id = new.supplier_id
          and coalesce(s.stock_exempt, false)
     ) then
    v_enabled := coalesce(
      (
        select (fs.value #>> '{}')::boolean
          from public.finance_settings fs
         where fs.key = 'require_delivery_image_before_approval'
      ),
      true
    );

    select coalesce(s.pay_before_delivery, false)
      into v_pay_before_delivery
      from public.suppliers s
     where s.id = new.supplier_id;

    if v_enabled and not coalesce(v_pay_before_delivery, false) then
      select gr.receipt_number,
             gr.purchase_order_id,
             coalesce(nullif(gr.image_url, ''), nullif(po.image_url, ''))
        into v_receipt_number, v_po_id, v_image_url
        from public.goods_receipts gr
        left join public.purchase_orders po on po.id = gr.purchase_order_id
       where gr.id = new.goods_receipt_id;

      if v_po_id is not null and v_image_url is null then
        raise exception 'pr_requires_delivery_image: %', v_receipt_number
          using errcode = 'P0001';
      end if;
    end if;
  end if;

  return new;
end;
$$;

-- Giữ nguyên quyền thực thi của hàm guard như từ migration gốc.
revoke all on function public.guard_payment_request_delivery_image() from public, anon, authenticated;

-- 3d. Never auto-receive a receipt for a stock_exempt supplier.
--     Copied from 20261012160000_auto_receive_on_payment.sql.
create or replace function public.auto_receive_on_payment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_enabled boolean;
  v_actor uuid;
  v_receipt record;
begin
  -- Toàn bộ thân trigger nằm trong BEGIN ... EXCEPTION để không bao giờ chặn việc chi.
  begin
    select (fs.value #>> '{}')::boolean
      into v_enabled
      from public.finance_settings fs
     where fs.key = 'warehouse_auto_receive_on_payment';

    if coalesce(v_enabled, false) is not true then
      return new;
    end if;

    if exists (
      select 1 from public.suppliers s
       where s.id = new.supplier_id
         and coalesce(s.stock_exempt, false)
    ) then
      return new;
    end if;

    v_actor := coalesce(auth.uid(), new.approved_by);

    if new.goods_receipt_id is not null then
      perform public.auto_receive_goods_receipt(new.goods_receipt_id, new.id, v_actor, 'payment');
    else
      for v_receipt in
        select gr.id
          from public.goods_receipts gr
         where gr.purchase_order_id = new.purchase_order_id
           and gr.status::text <> 'received'
         order by gr.created_at asc, gr.id asc
      loop
        perform public.auto_receive_goods_receipt(v_receipt.id, new.id, v_actor, 'payment');
      end loop;
    end if;
  exception when others then
    raise warning 'auto_receive_on_payment failed for payment request %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

revoke all on function public.auto_receive_on_payment() from public, anon, authenticated;
