-- owner 2026-12-08
-- One-off cleanup for supplier Nam Thành An (dịch vụ / không nhập kho).
-- NOT a migration. Must run AFTER 20261208100000_service_supplier_no_receipt.sql
-- because it relies on public.close_empty_goods_receipt(uuid) and the new
-- stock_label_source = 'rule' label.
--
-- Scope is exactly supplier 11f6f527-248e-4eb2-8c07-7bbe77e76fce:
--   * reverse the inventory batch(es) of goods receipt
--     ce7319b3-e529-4f3a-a899-76220cc17c1b: subtract the current batch
--     quantity from its inventory_items row (a mismatch aborts instead of
--     clamping), remove the auto-issue rows that reference those batches and
--     delete the batch; stock_location_moves is append-only, so a reverse row
--     is inserted;
--   * close goods receipts 4ebd297f-6c86-421c-b8d7-13cd07b1e661 and
--     05202fce-18b8-4adf-b460-e1d9f9486831 (cancelled when the live enum has
--     a cancelled label, otherwise the repo's existing empty-receipt deletion
--     path — no enum label is invented). The script aborts if the helper
--     reports skipped_has_stock;
--   * set PR-3DCE15DB and PR-9D12162D to không nhập kho with the service
--     reason. total_amount, status and payment_status are never written.
--
-- The supplier must already be stock_exempt = true; the script fails before
-- the stock reversal otherwise. Receipt ce7319b3 keeps its current status on
-- purpose: it is the historical service-fee document, while this cleanup only
-- removes the wrongly posted stock lot / auto issue / location move.
--
-- Idempotent: a second run removes no batch, reverses no already-reversed move,
-- closes no already-closed receipt, and updates no already-correct request.
-- begin/commit so the operator sees the before/after JSON below before the
-- transaction commits.

begin;

create temp table if not exists _nta_cleanup_before (
  snapshot jsonb not null
) on commit drop;
truncate _nta_cleanup_before;

create temp table if not exists _nta_cleanup_result (
  changed jsonb not null
) on commit drop;
truncate _nta_cleanup_result;

insert into _nta_cleanup_before (snapshot)
select jsonb_build_object(
  'supplier_id', '11f6f527-248e-4eb2-8c07-7bbe77e76fce',
  'batches', (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', b.id,
          'goods_receipt_id', b.goods_receipt_id,
          'inventory_item_id', b.inventory_item_id,
          'batch_number', b.batch_number,
          'quantity', b.quantity,
          'unit', b.unit
        )
        order by b.id
      ),
      '[]'::jsonb
    )
    from public.inventory_batches b
    join public.goods_receipts gr on gr.id = b.goods_receipt_id
    where b.goods_receipt_id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
      and gr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
  ),
  'receipts', (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', gr.id,
          'receipt_number', gr.receipt_number,
          'status', gr.status::text,
          'finalized_at', gr.finalized_at,
          'payment_request_id', gr.payment_request_id
        )
        order by gr.id
      ),
      '[]'::jsonb
    )
    from public.goods_receipts gr
    where gr.id in (
        '4ebd297f-6c86-421c-b8d7-13cd07b1e661',
        '05202fce-18b8-4adf-b460-e1d9f9486831'
      )
      and gr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
  ),
  'target_receipt', (
    select jsonb_build_object(
      'id', gr.id,
      'receipt_number', gr.receipt_number,
      'status', gr.status::text,
      'finalized_at', gr.finalized_at,
      'payment_request_id', gr.payment_request_id
    )
    from public.goods_receipts gr
    where gr.id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
      and gr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
  ),
  'auto_issues', (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', ai.id,
          'issue_number', ai.issue_number,
          'total_quantity', ai.total_quantity,
          'item_count', (
            select count(*)
            from public.goods_receipt_auto_issue_items aii
            where aii.auto_issue_id = ai.id
          )
        )
        order by ai.id
      ),
      '[]'::jsonb
    )
    from public.goods_receipt_auto_issues ai
    where ai.goods_receipt_id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
  ),
  'stock_location_moves', (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', m.id,
          'from_location', m.from_location,
          'to_location', m.to_location,
          'reason', m.reason,
          'moved_at', m.moved_at
        )
        order by m.id
      ),
      '[]'::jsonb
    )
    from public.stock_location_moves m
    where m.goods_receipt_id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
  ),
  'payment_requests', (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', pr.id,
          'request_number', pr.request_number,
          'total_amount', pr.total_amount,
          'status', pr.status::text,
          'payment_status', pr.payment_status::text,
          'requires_receipt', pr.requires_receipt,
          'no_receipt_reason', pr.no_receipt_reason,
          'stock_label_source', pr.stock_label_source,
          'goods_receipt_id', pr.goods_receipt_id
        )
        order by pr.request_number
      ),
      '[]'::jsonb
    )
    from public.payment_requests pr
    where pr.request_number in ('PR-3DCE15DB', 'PR-9D12162D')
      and pr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
  )
);

do $$
declare
  v_supplier uuid := '11f6f527-248e-4eb2-8c07-7bbe77e76fce';
  v_target_receipt uuid := 'ce7319b3-e529-4f3a-a899-76220cc17c1b';
  v_close_receipts uuid[] := array[
    '4ebd297f-6c86-421c-b8d7-13cd07b1e661'::uuid,
    '05202fce-18b8-4adf-b460-e1d9f9486831'::uuid
  ];
  v_reason text := 'NCC dịch vụ — không nhập kho';
  v_batch record;
  v_receipt_id uuid;
  v_close_result text;
  v_item_qty numeric;
  v_receipt_status text;
  v_batches_removed integer := 0;
  v_auto_issue_items_removed integer := 0;
  v_auto_issues_removed integer := 0;
  v_moves_reversed integer := 0;
  v_receipts_closed integer := 0;
  v_prs_updated integer := 0;
begin
  if not exists (select 1 from public.suppliers where id = v_supplier) then
    raise exception 'Nam Thanh An supplier % not found', v_supplier;
  end if;

  -- The new payment-request guard rejects PO-linked requires_receipt=false
  -- updates for a non-exempt supplier. Fail before the stock reversal instead
  -- of aborting after it.
  if not exists (
    select 1
    from public.suppliers
    where id = v_supplier
      and coalesce(stock_exempt, false)
  ) then
    raise exception 'supplier % must be stock_exempt = true before this cleanup', v_supplier;
  end if;

  select gr.status::text into v_receipt_status
  from public.goods_receipts gr
  where gr.id = v_target_receipt
    and gr.supplier_id = v_supplier;
  if not found then
    raise exception 'target goods receipt % not found for supplier %', v_target_receipt, v_supplier;
  end if;
  -- Decision: ce7319b3 is the historical service-fee document and keeps its
  -- current status. This cleanup removes the wrongly posted stock lot and its
  -- auto issue / location-move audit, not the historical receipt itself.

  -- Reverse the stock lot(s) of the target receipt. finalize added
  -- ROUND(actual_quantity) to inventory_items.quantity, so subtract the same
  -- rounded batch quantity here before deleting the lot. A mismatch aborts
  -- instead of clamping to zero and hiding lost stock.
  for v_batch in
    select b.inventory_item_id,
           sum(round(b.quantity)::integer)::integer as qty
    from public.inventory_batches b
    join public.goods_receipts gr on gr.id = b.goods_receipt_id
    where b.goods_receipt_id = v_target_receipt
      and gr.supplier_id = v_supplier
      and b.inventory_item_id is not null
    group by b.inventory_item_id
  loop
    select ii.quantity into v_item_qty
    from public.inventory_items ii
    where ii.id = v_batch.inventory_item_id
    for update;
    if not found then
      raise exception 'inventory item % for receipt % not found', v_batch.inventory_item_id, v_target_receipt;
    end if;
    if v_item_qty < v_batch.qty then
      raise exception 'inventory item % has % but receipt % batches require reversing %',
        v_batch.inventory_item_id, v_item_qty, v_target_receipt, v_batch.qty;
    end if;

    update public.inventory_items
       set quantity = quantity - v_batch.qty,
           updated_at = now()
     where id = v_batch.inventory_item_id;
  end loop;

  -- Remove the auto-issue rows before the batch: goods_receipt_auto_issue_items
  -- references inventory_batches with ON DELETE RESTRICT. The auto issue already
  -- netted the item to zero, so the batch quantity above is the correct reversal.
  delete from public.goods_receipt_auto_issue_items aii
  using public.goods_receipt_auto_issues ai
  where aii.auto_issue_id = ai.id
    and ai.goods_receipt_id = v_target_receipt;
  get diagnostics v_auto_issue_items_removed = row_count;

  delete from public.goods_receipt_auto_issues
  where goods_receipt_id = v_target_receipt;
  get diagnostics v_auto_issues_removed = row_count;

  -- stock_location_moves is append-only: record the reverse move instead of
  -- deleting the original audit row. One reverse row per receipt, idempotent.
  insert into public.stock_location_moves(goods_receipt_id, from_location, to_location, reason, moved_at)
  select m.goods_receipt_id, m.to_location, m.from_location,
         'nam_thanh_an_service_cleanup_reversal', now()
  from public.stock_location_moves m
  where m.goods_receipt_id = v_target_receipt
    and not exists (
      select 1
      from public.stock_location_moves r
      where r.goods_receipt_id = m.goods_receipt_id
        and r.reason = 'nam_thanh_an_service_cleanup_reversal'
    );
  get diagnostics v_moves_reversed = row_count;

  delete from public.inventory_batches b
  using public.goods_receipts gr
  where b.goods_receipt_id = v_target_receipt
    and gr.id = b.goods_receipt_id
    and gr.supplier_id = v_supplier;
  get diagnostics v_batches_removed = row_count;

  -- Close the two pending receipts. close_empty_goods_receipt uses the live
  -- cancelled label when it exists and otherwise deletes only an empty receipt
  -- (the existing cleanup path). Missing on a re-run is expected.
  foreach v_receipt_id in array v_close_receipts
  loop
    if exists (
      select 1
      from public.goods_receipts gr
      where gr.id = v_receipt_id
        and gr.supplier_id = v_supplier
    ) then
      v_close_result := public.close_empty_goods_receipt(v_receipt_id);
      if v_close_result = 'skipped_has_stock' then
        raise exception 'goods receipt % still has stock or is finalized; cleanup aborted', v_receipt_id;
      elsif v_close_result = 'missing' then
        raise exception 'goods receipt % not found during close; cleanup aborted', v_receipt_id;
      elsif v_close_result not in ('detached', 'already_detached') then
        raise exception 'goods receipt % close returned unexpected %', v_receipt_id, v_close_result;
      end if;

      -- 'already_cancelled' is not a change; keep the re-run counters at zero.
      if v_close_result = 'detached' then
        v_receipts_closed := v_receipts_closed + 1;
      end if;
    end if;
  end loop;

  -- Mark the two requests as không nhập kho. Only the no-receipt fields and
  -- the receipt link change; total_amount / status / payment_status stay put.
  update public.payment_requests
     set requires_receipt = false,
         no_receipt_reason = v_reason,
         no_receipt_set_at = coalesce(no_receipt_set_at, now()),
         stock_label_source = 'rule',
         goods_receipt_id = null,
         updated_at = now()
   where request_number in ('PR-3DCE15DB', 'PR-9D12162D')
     and supplier_id = v_supplier
     and (
       requires_receipt is distinct from false
       or no_receipt_reason is distinct from v_reason
       or stock_label_source is distinct from 'rule'
       or goods_receipt_id is not null
     );
  get diagnostics v_prs_updated = row_count;

  insert into _nta_cleanup_result (changed)
  values (
    jsonb_build_object(
      'batches_removed', v_batches_removed,
      'auto_issue_items_removed', v_auto_issue_items_removed,
      'auto_issues_removed', v_auto_issues_removed,
      'stock_location_moves_reversed', v_moves_reversed,
      'target_receipt_status', v_receipt_status,
      'receipts_closed', v_receipts_closed,
      'payment_requests_updated', v_prs_updated
    )
  );
end;
$$;

-- Before/after evidence. The after block is scoped to the same supplier and
-- exactly the same receipts / requests.
select jsonb_build_object(
  'supplier_id', '11f6f527-248e-4eb2-8c07-7bbe77e76fce',
  'before', (select snapshot from _nta_cleanup_before),
  'after', jsonb_build_object(
    'batches', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'id', b.id,
            'goods_receipt_id', b.goods_receipt_id,
            'inventory_item_id', b.inventory_item_id,
            'batch_number', b.batch_number,
            'quantity', b.quantity,
            'unit', b.unit
          )
          order by b.id
        ),
        '[]'::jsonb
      )
      from public.inventory_batches b
      join public.goods_receipts gr on gr.id = b.goods_receipt_id
      where b.goods_receipt_id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
        and gr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
    ),
    'target_receipt', (
      select jsonb_build_object(
        'id', gr.id,
        'receipt_number', gr.receipt_number,
        'status', gr.status::text,
        'finalized_at', gr.finalized_at,
        'payment_request_id', gr.payment_request_id
      )
      from public.goods_receipts gr
      where gr.id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
        and gr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
    ),
    'auto_issues', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'id', ai.id,
            'issue_number', ai.issue_number,
            'total_quantity', ai.total_quantity,
            'item_count', (
              select count(*)
              from public.goods_receipt_auto_issue_items aii
              where aii.auto_issue_id = ai.id
            )
          )
          order by ai.id
        ),
        '[]'::jsonb
      )
      from public.goods_receipt_auto_issues ai
      where ai.goods_receipt_id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
    ),
    'stock_location_moves', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'id', m.id,
            'from_location', m.from_location,
            'to_location', m.to_location,
            'reason', m.reason,
            'moved_at', m.moved_at
          )
          order by m.id
        ),
        '[]'::jsonb
      )
      from public.stock_location_moves m
      where m.goods_receipt_id = 'ce7319b3-e529-4f3a-a899-76220cc17c1b'
    ),
    'receipts', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'id', gr.id,
            'receipt_number', gr.receipt_number,
            'status', gr.status::text,
            'finalized_at', gr.finalized_at,
            'payment_request_id', gr.payment_request_id
          )
          order by gr.id
        ),
        '[]'::jsonb
      )
      from public.goods_receipts gr
      where gr.id in (
          '4ebd297f-6c86-421c-b8d7-13cd07b1e661',
          '05202fce-18b8-4adf-b460-e1d9f9486831'
        )
        and gr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
    ),
    'payment_requests', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'id', pr.id,
            'request_number', pr.request_number,
            'total_amount', pr.total_amount,
            'status', pr.status::text,
            'payment_status', pr.payment_status::text,
            'requires_receipt', pr.requires_receipt,
            'no_receipt_reason', pr.no_receipt_reason,
            'stock_label_source', pr.stock_label_source,
            'goods_receipt_id', pr.goods_receipt_id
          )
          order by pr.request_number
        ),
        '[]'::jsonb
      )
      from public.payment_requests pr
      where pr.request_number in ('PR-3DCE15DB', 'PR-9D12162D')
        and pr.supplier_id = '11f6f527-248e-4eb2-8c07-7bbe77e76fce'
    )
  ),
  'changed', (select changed from _nta_cleanup_result)
) as cleanup_result;

commit;
