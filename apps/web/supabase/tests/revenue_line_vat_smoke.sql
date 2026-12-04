-- ============================================================================
-- Rollback-only smoke for migration 20261204100000_revenue_line_vat.sql
--
-- Run against a local / shadow / linked database that has the base revenue
-- schema and the migration applied:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -f apps/web/supabase/tests/revenue_line_vat_smoke.sql
--
-- Everything runs inside BEGIN .. ROLLBACK. The test seeds only fixture rows
-- and never changes a real customer or revenue line.
--
-- Covers:
--   1. BEFORE INSERT trigger fills the customer rate from the effective date.
--   2. Lines before the effective date keep no VAT; date moves recompute.
--   3. Manual line overrides survive customer VAT changes and re-posting.
--   4. set_customer_vat audit + owner/staff gate + anon has no EXECUTE.
--   5. edit_revenue_ledger_line: absent key keeps, numeric overrides, null clears.
--   6. gross_revenue totals never change; receivables use total_with_vat.
-- ============================================================================

begin;

-- ---------------------------------------------------------------------------
-- Fixtures (auth ids / customers / source document only; revenue lines are
-- inserted with the trigger enabled below).
-- ---------------------------------------------------------------------------
set local session_replication_role = replica;

insert into auth.users (id, instance_id, aud, role, email) values
  ('c0000000-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'vat-smoke-owner@bmq.invalid'),
  ('c0000000-0000-4000-8000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'vat-smoke-staff@bmq.invalid'),
  ('c0000000-0000-4000-8000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'vat-smoke-viewer@bmq.invalid');

insert into public.user_roles (user_id, role) values
  ('c0000000-0000-4000-8000-000000000001', 'owner'),
  ('c0000000-0000-4000-8000-000000000002', 'staff');

-- Customer inserts must fire the VAT-history trigger, so leave replica mode now.
set local session_replication_role = origin;

insert into public.mini_crm_customers (id, customer_name, customer_group, vat_rate, vat_effective_from) values
  ('c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000102', 'Khách không VAT smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000105', 'Khách VAT lịch sử smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000106', 'Khách xóa VAT smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000108', 'Khách trùng tên smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000109', 'Khách trùng tên smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000110', 'Khách xóa CRM smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000112', 'Khách dời ngày không lịch sử smoke', 'b2b', null, null),
  ('c0000000-0000-4000-8000-000000000115', 'Khách route trùng smoke', 'b2b', null, null);

-- NPP parent / child for the fallback resolver.
insert into public.mini_crm_customers (id, customer_name, customer_group, is_npp, supplied_by_npp_customer_id) values
  ('c0000000-0000-4000-8000-000000000103', 'Đại lý không VAT smoke', 'banhmi_agency', false, 'c0000000-0000-4000-8000-000000000104'),
  ('c0000000-0000-4000-8000-000000000104', 'NPP VAT smoke', 'banhmi_agency', true, null),
  ('c0000000-0000-4000-8000-000000000113', 'NPP route-first smoke', 'banhmi_agency', true, null),
  ('c0000000-0000-4000-8000-000000000114', 'Agency route-first smoke', 'banhmi_agency', false, 'c0000000-0000-4000-8000-000000000113');

insert into public.revenue_source_documents (id, source_type, source_name, period, status, summary) values
  ('c0000000-0000-4000-8000-000000000201', 'manual_entry', 'VAT smoke', '2026-12', 'controlled', '{}'::jsonb);

-- Fixtures may not set VAT directly; use the gated RPC like production does.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 10, '2026-12-10');
reset role;

-- The expression index on normalized customer names must be maintainable by
-- an authenticated write (normalize function needs EXECUTE).
set local role authenticated;
insert into public.mini_crm_customers (id, customer_name, customer_group, vat_rate, vat_effective_from)
values ('c0000000-0000-4000-8000-000000000111', 'Khách index smoke', 'b2b', null, null);
update public.mini_crm_customers
set customer_name = 'Khách đổi tên index smoke'
where id = 'c0000000-0000-4000-8000-000000000111';
reset role;

do $$
begin
  if (select customer_name from public.mini_crm_customers where id = 'c0000000-0000-4000-8000-000000000111') <> 'Khách đổi tên index smoke' then
    raise exception 'TEST FAILED: authenticated customer insert/rename failed';
  end if;
end $$;

-- A direct INSERT with VAT must be rejected just like a direct UPDATE.
do $$
begin
  begin
    insert into public.mini_crm_customers (id, customer_name, customer_group, vat_rate, vat_effective_from)
    values ('c0000000-0000-4000-8000-000000000107', 'Khách tự cài VAT', 'b2b', 10, '2026-12-01');
    raise exception 'TEST FAILED: direct customer INSERT with VAT was accepted';
  exception
    when insufficient_privilege then null;
  end;

  if exists (select 1 from public.mini_crm_customers where id = 'c0000000-0000-4000-8000-000000000107') then
    raise exception 'TEST FAILED: blocked direct INSERT still created the customer';
  end if;
end $$;

-- 1) Trigger: on/after the effective date gets 10%; the earlier line stays null.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000301', 'c0000000-0000-4000-8000-000000000201', 1, '2026-12', '2026-12-09', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved'),
  ('c0000000-0000-4000-8000-000000000302', 'c0000000-0000-4000-8000-000000000201', 2, '2026-12', '2026-12-10', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved'),
  ('c0000000-0000-4000-8000-000000000303', 'c0000000-0000-4000-8000-000000000201', 3, '2026-12', '2026-12-15', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 200000, 200000, 'manual_entry', 'approved');

-- Explicit rate on insert: the trigger records this as a manual override.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, vat_rate, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000304', 'c0000000-0000-4000-8000-000000000201', 4, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 100000, 100000, 5, 'manual_entry', 'approved');

do $$
declare
  v_gross numeric;
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') is not null then
    raise exception 'TEST FAILED: a line before the effective date received VAT';
  end if;
  if (select vat_amount from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 0
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 100000 then
    raise exception 'TEST FAILED: no-VAT line amounts changed';
  end if;

  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 10
     or (select vat_amount from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 10000
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 110000 then
    raise exception 'TEST FAILED: on-effective-date line has wrong derived VAT';
  end if;

  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000303') <> 10
     or (select vat_amount from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000303') <> 20000
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000303') <> 220000 then
    raise exception 'TEST FAILED: later line has wrong derived VAT';
  end if;

  if (select vat_rate_overridden from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000304') is not true
     or (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000304') <> 5
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000304') <> 105000 then
    raise exception 'TEST FAILED: explicit line VAT was not recorded as an override';
  end if;

  select sum(gross_revenue) into v_gross
  from public.revenue_ledger_lines
  where id in (
    'c0000000-0000-4000-8000-000000000301',
    'c0000000-0000-4000-8000-000000000302',
    'c0000000-0000-4000-8000-000000000303',
    'c0000000-0000-4000-8000-000000000304'
  );
  if v_gross <> 500000 then
    raise exception 'TEST FAILED: gross_revenue changed while filling VAT: %', v_gross;
  end if;
end $$;

-- Insert a line before the effective date after the customer setting exists.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000305', 'c0000000-0000-4000-8000-000000000201', 5, '2026-12', '2026-11-20', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 50000, 50000, 'manual_entry', 'approved');

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000305') is not null then
    raise exception 'TEST FAILED: new pre-effective line received VAT';
  end if;
end $$;

select set_config('vat_smoke.gross_before', (
  select sum(gross_revenue)::text
  from public.revenue_ledger_lines
  where id in (
    'c0000000-0000-4000-8000-000000000301',
    'c0000000-0000-4000-8000-000000000302',
    'c0000000-0000-4000-8000-000000000303',
    'c0000000-0000-4000-8000-000000000304',
    'c0000000-0000-4000-8000-000000000305'
  )
), true);

-- ---------------------------------------------------------------------------
-- 2) RPC permissions (owner / staff only, no anon execute).
-- ---------------------------------------------------------------------------
do $$
begin
  if has_function_privilege('anon', 'public.set_customer_vat(uuid,numeric,date)', 'EXECUTE') then
    raise exception 'TEST FAILED: anon can execute set_customer_vat';
  end if;
  if not has_function_privilege('authenticated', 'public.set_customer_vat(uuid,numeric,date)', 'EXECUTE') then
    raise exception 'TEST FAILED: authenticated lost set_customer_vat EXECUTE';
  end if;
end $$;

set local role anon;
set local request.jwt.claims = '{"role":"anon"}';
do $$
begin
  begin
    perform public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 20, '2026-12-01');
    raise exception 'TEST FAILED: anon executed set_customer_vat';
  exception
    when insufficient_privilege then null;
  end;
end $$;
reset role;

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000003","role":"authenticated"}';
do $$
begin
  begin
    perform public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 20, '2026-12-01');
    raise exception 'TEST FAILED: a user without owner/staff set customer VAT';
  exception
    when insufficient_privilege then null;
  end;
end $$;
reset role;

-- Owner changes the customer rate. All non-overridden lines from 2026-12-01
-- change; line 304 keeps its manual 5%; line 305 stays outside the effective date.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 8, '2026-12-01');
reset role;

do $$
declare
  v_gross_after numeric;
  v_audit record;
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 8
     or (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 8
     or (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000303') <> 8 then
    raise exception 'TEST FAILED: customer VAT did not apply to lines on/after the effective date';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000304') <> 5 then
    raise exception 'TEST FAILED: customer VAT overwrote a manual line override';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000305') is not null then
    raise exception 'TEST FAILED: customer VAT touched a line before the effective date';
  end if;

  select * into v_audit
  from public.customer_vat_rate_audit_logs
  where customer_id = 'c0000000-0000-4000-8000-000000000101'
    and before_rate = 10
    and after_rate = 8
  order by created_at desc
  limit 1;
  if not found then
    raise exception 'TEST FAILED: customer VAT audit row is missing';
  end if;
  if v_audit.actor_id <> 'c0000000-0000-4000-8000-000000000001'
     or v_audit.after_effective_from <> '2026-12-01'
     or v_audit.affected_line_count <> 3 then
    raise exception 'TEST FAILED: customer VAT audit row is wrong: %', row_to_json(v_audit);
  end if;

  select sum(gross_revenue) into v_gross_after
  from public.revenue_ledger_lines
  where id in (
    'c0000000-0000-4000-8000-000000000301',
    'c0000000-0000-4000-8000-000000000302',
    'c0000000-0000-4000-8000-000000000303',
    'c0000000-0000-4000-8000-000000000304',
    'c0000000-0000-4000-8000-000000000305'
  );
  if v_gross_after <> current_setting('vat_smoke.gross_before')::numeric then
    raise exception 'TEST FAILED: gross_revenue changed after set_customer_vat';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3) A date move recomputes the non-overridden rate (finding: insert-only).
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000302',
  jsonb_build_object('revenue_date', '2026-11-01'),
  'smoke date move before effective'
);
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') is not null then
    raise exception 'TEST FAILED: moving a line before the effective date did not clear VAT';
  end if;
  if (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 100000 then
    raise exception 'TEST FAILED: pre-effective moved line still has VAT in total_with_vat';
  end if;
end $$;

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000302',
  jsonb_build_object('revenue_date', '2026-12-20'),
  'smoke date move after effective'
);
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 8 then
    raise exception 'TEST FAILED: moving a line after the effective date did not restore customer VAT';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4) edit_revenue_ledger_line VAT patch semantics.
--    Key absent keeps, numeric value overrides, explicit null clears.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000301',
  jsonb_build_object('vat_rate', 7),
  'smoke override VAT'
);
reset role;

do $$
declare
  v_before numeric;
  v_after numeric;
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 7
     or (select vat_rate_overridden from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') is not true
     or (select vat_amount from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 7000
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 107000 then
    raise exception 'TEST FAILED: numeric vat_rate patch was not saved as an override';
  end if;

  select (before_payload->>'vat_rate')::numeric, (after_payload->>'vat_rate')::numeric
  into v_before, v_after
  from public.revenue_ledger_line_audit_logs
  where ledger_line_id = 'c0000000-0000-4000-8000-000000000301'
    and action = 'edit'
    and note = 'smoke override VAT'
  order by id desc
  limit 1;
  if not found then
    raise exception 'TEST FAILED: edit VAT audit row is missing';
  end if;
  if v_before <> 8 or v_after <> 7 then
    raise exception 'TEST FAILED: line VAT audit before/after is wrong: % -> %', v_before, v_after;
  end if;
end $$;

-- Customer setting must not overwrite the manual override.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 12, '2026-12-01');
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 7 then
    raise exception 'TEST FAILED: customer VAT overwrote an explicit line override';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 12 then
    raise exception 'TEST FAILED: non-overridden line did not follow the customer rate';
  end if;
end $$;

-- Explicit null clears the line rate and keeps it cleared as an override.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000301',
  jsonb_build_object('vat_rate', null),
  'smoke clear VAT'
);
reset role;

do $$
declare
  v_after_is_null boolean;
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') is not null
     or (select vat_rate_overridden from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') is not true
     or (select vat_amount from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 0
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') <> 100000 then
    raise exception 'TEST FAILED: explicit null did not clear the line VAT';
  end if;

  select after_payload->>'vat_rate' is null into v_after_is_null
  from public.revenue_ledger_line_audit_logs
  where ledger_line_id = 'c0000000-0000-4000-8000-000000000301'
    and action = 'edit'
    and note = 'smoke clear VAT'
  order by id desc
  limit 1;
  if not found then
    raise exception 'TEST FAILED: clear-VAT audit row is missing';
  end if;
  if not v_after_is_null then
    raise exception 'TEST FAILED: clear-VAT audit does not keep the after=null value';
  end if;
end $$;

-- A later customer setting must not resurrect a deliberately cleared line.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 10, '2026-12-01');
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000301') is not null then
    raise exception 'TEST FAILED: customer setting resurrected an intentional clear';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000303') <> 10 then
    raise exception 'TEST FAILED: non-overridden line did not follow the final customer rate';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5) Clearing requires an effective date, and a future clear keeps old periods.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
do $$
begin
  begin
    perform public.set_customer_vat('c0000000-0000-4000-8000-000000000101', null, null);
    raise exception 'TEST FAILED: null rate and null effective date were accepted';
  exception
    when not_null_violation then null;
  end;
end $$;

select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', null, '2027-01-01');
reset role;

do $$
declare
  v_audit record;
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000303') <> 10 then
    raise exception 'TEST FAILED: a future clear erased a past period line';
  end if;

  select * into v_audit
  from public.customer_vat_rate_audit_logs
  where customer_id = 'c0000000-0000-4000-8000-000000000101'
    and after_rate is null
  order by created_at desc
  limit 1;
  if not found then
    raise exception 'TEST FAILED: future clear audit row is missing';
  end if;
  if v_audit.affected_line_count <> 0 then
    raise exception 'TEST FAILED: future clear changed historical lines: %', v_audit.affected_line_count;
  end if;
end $$;

-- Restore the customer rate for the remaining checks.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 10, '2026-12-01');
reset role;

-- ---------------------------------------------------------------------------
-- 6) A re-post carries only the matching line's override, not the whole order.
-- ---------------------------------------------------------------------------
update public.revenue_ledger_lines
set source_ref = 'smoke-repost-304',
    approval_status = 'superseded',
    raw_payload = raw_payload || jsonb_build_object('dealer_order_item_id', 'smoke-item-304')
where id = 'c0000000-0000-4000-8000-000000000304';

-- Another item of the same order/ref with a different override.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, vat_rate, source_type,
  approval_status, source_ref, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000318', 'c0000000-0000-4000-8000-000000000201', 10, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 100000, 100000, 0, 'manual_entry', 'superseded', 'smoke-repost-304', jsonb_build_object('dealer_order_item_id', 'smoke-item-318'));

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type,
  approval_status, source_ref, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000306', 'c0000000-0000-4000-8000-000000000201', 6, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved', 'smoke-repost-304', jsonb_build_object('dealer_order_item_id', 'smoke-item-304'));

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000306') <> 5
     or (select vat_rate_overridden from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000306') is not true
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000306') <> 105000 then
    raise exception 'TEST FAILED: re-post lost the manual VAT override or spread another item override';
  end if;
end $$;

-- Amounts that already include VAT are never charged twice, and a newer email
-- (new source_ref, same dedupe key) keeps the manual override.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, product_name, quantity, unit_price, gross_revenue,
  vat_rate, source_type, approval_status, source_ref, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000391', 'c0000000-0000-4000-8000-000000000201', 91, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 'Bánh incl', 1, 1080000, 1080000, 8, 'manual_entry', 'approved', null, jsonb_build_object('amount_includes_vat', true, 'vat_handling', 'no_extra_multiplier')),
  ('c0000000-0000-4000-8000-000000000392', 'c0000000-0000-4000-8000-000000000201', 92, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 'Bánh dedupe', 1, 100000, 100000, 0, 'manual_entry', 'approved', 'smoke-email-1', jsonb_build_object('source_dedupe_key', 'smoke-dedupe-1'));

update public.revenue_ledger_lines set approval_status = 'superseded'
where id = 'c0000000-0000-4000-8000-000000000392';

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, product_name, quantity, unit_price, gross_revenue,
  source_type, approval_status, source_ref, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000393', 'c0000000-0000-4000-8000-000000000201', 93, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 'Bánh dedupe', 1, 100000, 100000, 'manual_entry', 'approved', 'smoke-email-2', jsonb_build_object('source_dedupe_key', 'smoke-dedupe-1'));

do $$
begin
  if (select (vat_amount, total_with_vat) from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000391') is distinct from (0.00::numeric(16,2), 1080000.00::numeric(16,2)) then
    raise exception 'TEST FAILED: VAT added to an amount that already includes VAT';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000393') is distinct from 0 then
    raise exception 'TEST FAILED: override lost when a newer email re-posted the line';
  end if;
end $$;

delete from public.revenue_ledger_lines where id in (
  'c0000000-0000-4000-8000-000000000391',
  'c0000000-0000-4000-8000-000000000392',
  'c0000000-0000-4000-8000-000000000393'
);

-- Second consecutive re-post: the newest superseded generation must win.
update public.revenue_ledger_lines
set approval_status = 'superseded'
where id = 'c0000000-0000-4000-8000-000000000306';

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type,
  approval_status, source_ref, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000319', 'c0000000-0000-4000-8000-000000000201', 17, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved', 'smoke-repost-304', jsonb_build_object('dealer_order_item_id', 'smoke-item-304'));

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000319') <> 5
     or (select vat_rate_overridden from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000319') is not true then
    raise exception 'TEST FAILED: second re-post did not use the newest superseded generation';
  end if;
end $$;

-- A parser re-run can shift source_row_number; the stable raw_line key must
-- still carry the override.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, product_name, quantity, unit_price, gross_revenue,
  vat_rate, source_type, approval_status, source_ref, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000326', 'c0000000-0000-4000-8000-000000000201', 23, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 'Bánh stable', 1, 100000, 100000, 5, 'manual_entry', 'approved', 'smoke-repost-stable', jsonb_build_object('raw_line', 'stable-line-1'));

update public.revenue_ledger_lines
set approval_status = 'superseded'
where id = 'c0000000-0000-4000-8000-000000000326';

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, product_name, quantity, unit_price, gross_revenue,
  source_type, approval_status, source_ref, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000327', 'c0000000-0000-4000-8000-000000000201', 24, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 'Bánh stable', 1, 100000, 100000, 'manual_entry', 'approved', 'smoke-repost-stable', jsonb_build_object('raw_line', 'stable-line-1'));

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000327') <> 5
     or (select vat_rate_overridden from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000327') is not true then
    raise exception 'TEST FAILED: shifted source_row_number lost the stable-line override';
  end if;
end $$;

delete from public.revenue_ledger_lines where id in (
  'c0000000-0000-4000-8000-000000000327',
  'c0000000-0000-4000-8000-000000000326'
);

delete from public.revenue_ledger_lines where id in (
  'c0000000-0000-4000-8000-000000000319',
  'c0000000-0000-4000-8000-000000000306',
  'c0000000-0000-4000-8000-000000000318'
);
update public.revenue_ledger_lines
set source_ref = null, approval_status = 'approved', raw_payload = raw_payload - 'dealer_order_item_id'
where id = 'c0000000-0000-4000-8000-000000000304';

-- ---------------------------------------------------------------------------
-- 7) NPP parent, route and name fallbacks use the same resolver as the page.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000104', 9, '2026-12-01');
reset role;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, parent_customer_id, customer_name, quantity, unit_price, gross_revenue,
  source_type, approval_status, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000307', 'c0000000-0000-4000-8000-000000000201', 7, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000103', 'c0000000-0000-4000-8000-000000000104', 'Đại lý không VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved', '{}'::jsonb),
  ('c0000000-0000-4000-8000-000000000308', 'c0000000-0000-4000-8000-000000000201', 8, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000103', null, 'Đại lý không VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved', jsonb_build_object('route_customer_id', 'c0000000-0000-4000-8000-000000000104')),
  ('c0000000-0000-4000-8000-000000000309', 'c0000000-0000-4000-8000-000000000201', 9, '2026-12', '2026-12-12', 'B2B', null, null, 'Khách VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved', '{}'::jsonb),
  -- No explicit parent: supplied_by_npp_customer_id must supply it.
  ('c0000000-0000-4000-8000-000000000313', 'c0000000-0000-4000-8000-000000000201', 11, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000103', null, 'Đại lý không VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved', '{}'::jsonb),
  -- Route given by name only (no route id) still resolves to the route customer.
  ('c0000000-0000-4000-8000-000000000314', 'c0000000-0000-4000-8000-000000000201', 12, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000103', null, 'Đại lý không VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved', jsonb_build_object('route_customer_name', 'NPP VAT smoke'));

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000307') <> 9 then
    raise exception 'TEST FAILED: NPP parent VAT did not reach an agency line without its own rate';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000308') <> 9 then
    raise exception 'TEST FAILED: route customer VAT did not reach the line';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000309') <> 10 then
    raise exception 'TEST FAILED: name-matched line did not receive customer VAT';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000313') <> 9 then
    raise exception 'TEST FAILED: supplied_by_npp_customer_id parent fallback did not apply VAT';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000314') <> 9 then
    raise exception 'TEST FAILED: route-name fallback did not apply VAT';
  end if;
end $$;

delete from public.revenue_ledger_lines where id in (
  'c0000000-0000-4000-8000-000000000307',
  'c0000000-0000-4000-8000-000000000308',
  'c0000000-0000-4000-8000-000000000309',
  'c0000000-0000-4000-8000-000000000313',
  'c0000000-0000-4000-8000-000000000314'
);

-- A route child of the line's direct NPP customer wins over the NPP rate.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000113', 10, '2026-12-01');
select public.set_customer_vat('c0000000-0000-4000-8000-000000000114', 8, '2026-12-01');
reset role;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, parent_customer_id, customer_name, quantity, unit_price, gross_revenue,
  source_type, approval_status, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000329', 'c0000000-0000-4000-8000-000000000201', 26, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000113', 'c0000000-0000-4000-8000-000000000113', 'NPP route-first smoke', 1, 100000, 100000, 'manual_entry', 'approved', jsonb_build_object('route_customer_id', 'c0000000-0000-4000-8000-000000000114', 'route_customer_name', 'Agency route-first smoke'));

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000329') <> 8 then
    raise exception 'TEST FAILED: NPP direct rate overrode the route agency rate';
  end if;
end $$;

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000114', 7, '2026-12-01');
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000329') <> 7 then
    raise exception 'TEST FAILED: setting route agency VAT did not update the NPP line';
  end if;
end $$;

delete from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000329';

-- Route given by name only, with a non-null parent, must still be recalculated
-- when that agency's VAT changes.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, parent_customer_id, customer_name, quantity, unit_price, gross_revenue,
  source_type, approval_status, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000330', 'c0000000-0000-4000-8000-000000000201', 27, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000113', 'c0000000-0000-4000-8000-000000000113', 'NPP route-first smoke', 1, 100000, 100000, 'manual_entry', 'approved', jsonb_build_object('route_customer_name', 'Agency route-first smoke'));

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000330') <> 7 then
    raise exception 'TEST FAILED: route-name-only line did not use the agency rate';
  end if;
end $$;

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000114', 6, '2026-12-01');
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000330') <> 6 then
    raise exception 'TEST FAILED: route-name-only line was not recalculated for the agency';
  end if;
end $$;

delete from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000330';

-- ---------------------------------------------------------------------------
-- 8) Staff can set customer VAT too.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000002","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000102', 8, '2026-12-01');
reset role;

do $$
begin
  if (select vat_rate from public.mini_crm_customers where id = 'c0000000-0000-4000-8000-000000000102') <> 8 then
    raise exception 'TEST FAILED: staff could not set customer VAT';
  end if;
  if not exists (
    select 1 from public.customer_vat_rate_audit_logs
    where customer_id = 'c0000000-0000-4000-8000-000000000102'
      and actor_id = 'c0000000-0000-4000-8000-000000000002'
      and after_rate = 8
  ) then
    raise exception 'TEST FAILED: staff customer VAT change was not audited';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 9) Direct PostgREST writes to VAT columns are blocked.
-- ---------------------------------------------------------------------------
do $$
begin
  begin
    update public.mini_crm_customers
    set vat_rate = 99
    where id = 'c0000000-0000-4000-8000-000000000102';
    raise exception 'TEST FAILED: direct customer VAT write was accepted';
  exception
    when insufficient_privilege then null;
  end;

  if (select vat_rate from public.mini_crm_customers where id = 'c0000000-0000-4000-8000-000000000102') <> 8 then
    raise exception 'TEST FAILED: blocked direct write still changed the customer rate';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 10) set_customer_vat must not rewrite superseded lines or count them.
-- ---------------------------------------------------------------------------
update public.revenue_ledger_lines
set approval_status = 'superseded'
where id = 'c0000000-0000-4000-8000-000000000302';

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 11, '2026-12-01');
reset role;

do $$
declare
  v_audit record;
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000302') <> 10 then
    raise exception 'TEST FAILED: superseded line VAT was rewritten';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000303') <> 11 then
    raise exception 'TEST FAILED: active line did not receive the new customer rate';
  end if;

  select * into v_audit
  from public.customer_vat_rate_audit_logs
  where customer_id = 'c0000000-0000-4000-8000-000000000101'
    and before_rate = 10
    and after_rate = 11
  order by created_at desc
  limit 1;
  if not found then
    raise exception 'TEST FAILED: superseded-filter audit row is missing';
  end if;
  if v_audit.affected_line_count <> 1 then
    raise exception 'TEST FAILED: superseded line counted in affected_line_count: %', v_audit.affected_line_count;
  end if;
end $$;

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000101', 10, '2026-12-01');
reset role;

update public.revenue_ledger_lines
set approval_status = 'approved'
where id = 'c0000000-0000-4000-8000-000000000302';

-- ---------------------------------------------------------------------------
-- 11) Effective-dated history keeps the old rate for earlier periods, and
--     correcting an effective date later recomputes the gap.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000105', 8, '2026-01-01');
select public.set_customer_vat('c0000000-0000-4000-8000-000000000105', 10, '2026-12-01');
reset role;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000310', 'c0000000-0000-4000-8000-000000000201', 13, '2026-11', '2026-11-15', 'B2B', 'c0000000-0000-4000-8000-000000000105', 'Khách VAT lịch sử smoke', 1, 100000, 100000, 'manual_entry', 'approved'),
  ('c0000000-0000-4000-8000-000000000311', 'c0000000-0000-4000-8000-000000000201', 14, '2026-12', '2026-12-05', 'B2B', 'c0000000-0000-4000-8000-000000000105', 'Khách VAT lịch sử smoke', 1, 100000, 100000, 'manual_entry', 'approved');

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000310') <> 8 then
    raise exception 'TEST FAILED: historical November rate was not kept';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000311') <> 10 then
    raise exception 'TEST FAILED: December line did not get the December rate';
  end if;
end $$;

-- Correct 10% from 1 December to 10 December.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000105', 10, '2026-12-10');
reset role;

do $$
declare
  v_audit record;
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000311') <> 8 then
    raise exception 'TEST FAILED: date correction left 10 percent on a line before the corrected date';
  end if;
  if (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000311') <> 108000 then
    raise exception 'TEST FAILED: corrected line total is not 8 percent';
  end if;

  select * into v_audit
  from public.customer_vat_rate_audit_logs
  where customer_id = 'c0000000-0000-4000-8000-000000000105'
    and before_effective_from = '2026-12-01'
    and after_effective_from = '2026-12-10'
  order by created_at desc
  limit 1;
  if not found then
    raise exception 'TEST FAILED: effective-date correction audit row is missing';
  end if;
  if v_audit.before_rate <> 10 or v_audit.after_rate <> 10 then
    raise exception 'TEST FAILED: effective-date correction audit rates are wrong';
  end if;
end $$;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000312', 'c0000000-0000-4000-8000-000000000201', 15, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000105', 'Khách VAT lịch sử smoke', 1, 100000, 100000, 'manual_entry', 'approved');

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000312') <> 10 then
    raise exception 'TEST FAILED: line after corrected effective date did not get 10 percent';
  end if;
end $$;

delete from public.revenue_ledger_lines where id in (
  'c0000000-0000-4000-8000-000000000310',
  'c0000000-0000-4000-8000-000000000311',
  'c0000000-0000-4000-8000-000000000312'
);

-- Correcting the first effective date later must clear the gap even when the
-- customer has no earlier history point.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000112', 10, '2026-03-01');
reset role;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000328', 'c0000000-0000-4000-8000-000000000201', 25, '2026-03', '2026-03-15', 'B2B', 'c0000000-0000-4000-8000-000000000112', 'Khách dời ngày không lịch sử smoke', 1, 100000, 100000, 'manual_entry', 'approved');

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000112', 10, '2026-04-01');
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000328') is not null
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000328') <> 100000 then
    raise exception 'TEST FAILED: date correction left VAT in the gap without earlier history';
  end if;
end $$;

delete from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000328';

-- ---------------------------------------------------------------------------
-- 12) Moving a null-rate clear later must keep the earlier clear effective.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000106', 10, '2026-01-01');
select public.set_customer_vat('c0000000-0000-4000-8000-000000000106', null, '2026-03-01');
reset role;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000320', 'c0000000-0000-4000-8000-000000000201', 18, '2026-02', '2026-02-15', 'B2B', 'c0000000-0000-4000-8000-000000000106', 'Khách xóa VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved'),
  ('c0000000-0000-4000-8000-000000000321', 'c0000000-0000-4000-8000-000000000201', 19, '2026-03', '2026-03-15', 'B2B', 'c0000000-0000-4000-8000-000000000106', 'Khách xóa VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved');

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000320') <> 10 then
    raise exception 'TEST FAILED: pre-clear line did not keep 10 percent';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000321') is not null then
    raise exception 'TEST FAILED: March line was not cleared';
  end if;
end $$;

-- Move the clear from March to April.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000106', null, '2026-04-01');
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000321') is not null then
    raise exception 'TEST FAILED: moving the clear to April revived March VAT';
  end if;
end $$;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000322', 'c0000000-0000-4000-8000-000000000201', 20, '2026-04', '2026-04-15', 'B2B', 'c0000000-0000-4000-8000-000000000106', 'Khách xóa VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved');

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000322') is not null then
    raise exception 'TEST FAILED: April line should be cleared';
  end if;
end $$;

delete from public.revenue_ledger_lines where id in (
  'c0000000-0000-4000-8000-000000000320',
  'c0000000-0000-4000-8000-000000000321',
  'c0000000-0000-4000-8000-000000000322'
);

-- ---------------------------------------------------------------------------
-- 13) Renaming a manual line re-resolves its CRM customer id and VAT.
-- ---------------------------------------------------------------------------
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000315', 'c0000000-0000-4000-8000-000000000201', 16, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000101', 'Khách VAT smoke', 1, 100000, 100000, 'manual_entry', 'approved');

update public.revenue_ledger_lines
set raw_payload = jsonb_build_object(
  'route_customer_id', 'c0000000-0000-4000-8000-000000000101',
  'route_customer_name', 'Khách VAT smoke'
)
where id = 'c0000000-0000-4000-8000-000000000315';

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') <> 10 then
    raise exception 'TEST FAILED: rename fixture did not start at customer A VAT';
  end if;
end $$;

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000315',
  jsonb_build_object('customer_name', 'Khách không VAT smoke'),
  'smoke rename customer'
);
reset role;

do $$
begin
  if (select customer_id from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') <> 'c0000000-0000-4000-8000-000000000102' then
    raise exception 'TEST FAILED: renaming the line did not re-resolve the CRM customer id';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') <> 8 then
    raise exception 'TEST FAILED: renamed line did not use the new customer VAT';
  end if;
  if ((select raw_payload from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') ? 'route_customer_id')
     or ((select raw_payload from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') ? 'route_customer_name') then
    raise exception 'TEST FAILED: old route keys stayed on the reassigned line';
  end if;
end $$;

-- No unique CRM match: keep the existing customer ids instead of detaching.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000315',
  jsonb_build_object('customer_name', 'Tên không có trong CRM'),
  'smoke rename no match'
);
reset role;

do $$
begin
  if (select customer_id from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') <> 'c0000000-0000-4000-8000-000000000102'
     or (select parent_customer_id from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') is not null then
    raise exception 'TEST FAILED: unmatched rename detached the line from its customer';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') <> 8 then
    raise exception 'TEST FAILED: unmatched rename changed the existing customer VAT';
  end if;
end $$;

-- Keep line 315 (it has an edit audit row with ON DELETE RESTRICT); the final
-- rollback removes it. The final totals below use an explicit line list.

-- Reset an override back to the customer's automatic rate.
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000315',
  jsonb_build_object('vat_rate', 0),
  'smoke override for reset'
);
select public.edit_revenue_ledger_line(
  'c0000000-0000-4000-8000-000000000315',
  jsonb_build_object('reset_vat_override', true),
  'smoke reset override'
);
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') <> 8
     or (select vat_rate_overridden from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000315') is not false then
    raise exception 'TEST FAILED: reset_vat_override did not restore the customer rate';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 13a) Deleting a CRM customer must not erase VAT from billed lines.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000110', 10, '2026-12-01');
reset role;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_id, customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000325', 'c0000000-0000-4000-8000-000000000201', 22, '2026-12', '2026-12-12', 'B2B', 'c0000000-0000-4000-8000-000000000110', 'Khách xóa CRM smoke', 1, 100000, 100000, 'manual_entry', 'approved');

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000325') <> 10 then
    raise exception 'TEST FAILED: deletion fixture did not start at 10 percent';
  end if;
end $$;

delete from public.mini_crm_customers where id = 'c0000000-0000-4000-8000-000000000110';

do $$
begin
  if (select customer_id from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000325') is not null then
    raise exception 'TEST FAILED: customer delete did not set the line customer_id null';
  end if;
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000325') <> 10
     or (select total_with_vat from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000325') <> 110000 then
    raise exception 'TEST FAILED: customer delete erased billed VAT from the line';
  end if;
end $$;

delete from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000325';

-- ---------------------------------------------------------------------------
-- 13b) Duplicate normalized names must not supply VAT.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000108', 8, '2026-12-01');
reset role;

insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_name, quantity, unit_price, gross_revenue, source_type, approval_status
) values
  ('c0000000-0000-4000-8000-000000000324', 'c0000000-0000-4000-8000-000000000201', 21, '2026-12', '2026-12-12', 'B2B', 'Khách trùng tên smoke', 1, 100000, 100000, 'manual_entry', 'approved');

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000324') is not null then
    raise exception 'TEST FAILED: duplicate normalized names supplied VAT';
  end if;
end $$;

delete from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000324';

-- An ambiguous route name must block the name fallback during recalculation
-- just like it does during insert.
insert into public.revenue_ledger_lines (
  id, source_document_id, source_row_number, period, revenue_date, channel,
  customer_name, quantity, unit_price, gross_revenue, source_type, approval_status, raw_payload
) values
  ('c0000000-0000-4000-8000-000000000331', 'c0000000-0000-4000-8000-000000000201', 28, '2026-12', '2026-12-12', 'B2B', 'Khách route trùng smoke', 1, 100000, 100000, 'manual_entry', 'approved', jsonb_build_object('route_customer_name', 'Khách trùng tên smoke'));

set local role authenticated;
set local request.jwt.claims = '{"sub":"c0000000-0000-4000-8000-000000000001","role":"authenticated"}';
select public.set_customer_vat('c0000000-0000-4000-8000-000000000115', 12, '2026-12-01');
reset role;

do $$
begin
  if (select vat_rate from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000331') is not null then
    raise exception 'TEST FAILED: recalculation applied VAT through an ambiguous route name';
  end if;
end $$;

delete from public.revenue_ledger_lines where id = 'c0000000-0000-4000-8000-000000000331';

-- ---------------------------------------------------------------------------
-- 14) Receivable totals use total_with_vat; gross totals stay VAT-exclusive.
-- ---------------------------------------------------------------------------
do $$
declare
  v_gross numeric;
  v_receivable numeric;
begin
  select coalesce(sum(gross_revenue), 0), coalesce(sum(total_with_vat), 0)
  into v_gross, v_receivable
  from public.revenue_ledger_lines
  where id in (
    'c0000000-0000-4000-8000-000000000301',
    'c0000000-0000-4000-8000-000000000302',
    'c0000000-0000-4000-8000-000000000303',
    'c0000000-0000-4000-8000-000000000304',
    'c0000000-0000-4000-8000-000000000305'
  );

  -- gross: 100000 + 100000 + 200000 + 100000 + 50000 = 550000
  -- receivable: 100000 (cleared override) + 110000 + 220000 + 105000 + 50000 = 585000
  if v_gross <> 550000 then
    raise exception 'TEST FAILED: gross revenue total changed: %', v_gross;
  end if;
  if v_receivable <> 585000 then
    raise exception 'TEST FAILED: receivable total does not use total_with_vat: %', v_receivable;
  end if;
end $$;

do $$
begin
  raise notice 'SMOKE PASSED: revenue line VAT trigger, effective date, override survival, RPC gates, audit and totals';
end $$;
rollback;
