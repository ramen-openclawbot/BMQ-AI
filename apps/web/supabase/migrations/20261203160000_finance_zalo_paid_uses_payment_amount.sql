-- Owner 03/12/2026: "✅ ĐÃ CHI BẰNG UNC" in nhóm Duyệt chi showed the payment
-- request total (45.663.120 đ for PR-0383703F) while this UNC paid only
-- 18.940.800 đ (second of two payments). The supplier group already used the
-- payment amount. The paid notice now states the amount allocated to this
-- request by its latest payment, and the running total when paid in parts.
create or replace function public.build_finance_zalo_payment_request_message(p_request_id uuid, p_event_type text)
returns text
language plpgsql
stable security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_pr public.payment_requests%rowtype;
  v_supplier text;
  v_po text;
  v_grn text;
  v_link text;
  v_latest_payment uuid;
  v_this_amount numeric;
  v_paid_total numeric;
  v_payment_count integer;
begin
  select * into v_pr from public.payment_requests where id = p_request_id;
  if not found then
    return null;
  end if;

  select s.name into v_supplier from public.suppliers s where s.id = v_pr.supplier_id;
  select po.po_number into v_po from public.purchase_orders po where po.id = v_pr.purchase_order_id;
  select gr.receipt_number into v_grn from public.goods_receipts gr where gr.id = v_pr.goods_receipt_id;

  v_link := 'https://ai.banhmique.vn/payment-requests?id=' || v_pr.id::text;

  if p_event_type = 'payment_request_paid' then
    select a.payment_id into v_latest_payment
    from public.payment_allocations a
    left join public.payments p on p.id = a.payment_id
    where a.payment_request_id = v_pr.id
    order by coalesce(p.created_at, a.created_at) desc, a.created_at desc, a.id desc
    limit 1;

    if v_latest_payment is not null then
      select sum(a.amount) into v_this_amount
      from public.payment_allocations a
      where a.payment_request_id = v_pr.id and a.payment_id = v_latest_payment;

      select sum(a.amount), count(distinct a.payment_id)
        into v_paid_total, v_payment_count
      from public.payment_allocations a
      where a.payment_request_id = v_pr.id;
    end if;

    return concat_ws(
      E'\n',
      '✅ ĐÃ CHI BẰNG UNC',
      '',
      'Mã duyệt chi: ' || v_pr.request_number,
      'Nhà cung cấp: ' || coalesce(v_supplier, 'Chưa xác định'),
      'Số tiền: ' || public.finance_format_vnd(coalesce(v_this_amount, v_pr.total_amount)),
      case when coalesce(v_payment_count, 0) > 1 then
        'Tổng đã chi phiếu này: ' || public.finance_format_vnd(v_paid_total)
          || ' (' || v_payment_count || ' lần)'
      end,
      'Trạng thái: đã duyệt và đã thanh toán',
      case when v_po is not null then 'PO: ' || v_po end,
      case when v_grn is not null then 'Phiếu nhận: ' || v_grn end,
      '',
      'Xem chi tiết: ' || v_link
    );
  end if;

  return concat_ws(
    E'\n',
    '💳 DUYỆT CHI MỚI',
    '',
    'Mã duyệt chi: ' || v_pr.request_number,
    'Nhà cung cấp: ' || coalesce(v_supplier, 'Chưa xác định'),
    'Số tiền: ' || public.finance_format_vnd(v_pr.total_amount),
    case when v_po is not null then 'PO: ' || v_po end,
    case when v_grn is not null then 'Phiếu nhận: ' || v_grn end,
    '',
    'Xem chi tiết: ' || v_link
  );
end;
$function$;
