-- ============================================================================
-- Rollback-only smoke test for the finance cash forecast migration.
--
-- Apply nothing here: this script assumes
-- 20261211180000_finance_cash_forecast.sql (and the earlier finance modules it
-- builds on) were already executed. It opens its own transaction, exercises
-- the RPCs and always rolls back.
--
-- Run from apps/web only against a database where the migration is already
-- applied, and stop on the first error:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -f scripts/smoke_finance_cash_forecast.sql
--
-- Do NOT pipe the migration ahead of this file in a plain psql invocation:
-- the migration DDL would autocommit before this script's begin. If the
-- migration must be exercised in the same disposable transaction, prepend
-- begin and keep ON_ERROR_STOP, for example:
--   { echo 'begin;'; cat supabase/migrations/20261211180000_finance_cash_forecast.sql \
--       scripts/smoke_finance_cash_forecast.sql; } | psql -v ON_ERROR_STOP=1 "$DATABASE_URL"
-- ============================================================================
begin;

-- service_role context: the private editor helper accepts this automation role.
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config(
  'request.jwt.claims',
  json_build_object('role', 'service_role')::text,
  true
);
set local role service_role;

do $$
declare
  v_inputs jsonb;
  v_result jsonb;
  v_settings jsonb;
  v_today date;
  v_item_id uuid;
  v_key text;
  v_count bigint;
  v_rls boolean;
begin
  -- 1. The read RPC runs and returns every contract key.
  v_inputs := public.finance_cash_forecast_inputs();

  foreach v_key in array array[
    'today',
    'settings',
    'items',
    'bank_balance',
    'sales_daily',
    'payments_weekly',
    'payroll_monthly',
    'payables',
    'old_pending_total',
    'old_pending_count'
  ] loop
    if not (v_inputs ? v_key) then
      raise exception 'SMOKE_RESULT FAIL inputs_missing_key_%', v_key;
    end if;
  end loop;

  if jsonb_typeof(v_inputs -> 'settings') <> 'object' then
    raise exception 'SMOKE_RESULT FAIL settings_not_object';
  end if;
  if jsonb_typeof(v_inputs -> 'items') <> 'array' then
    raise exception 'SMOKE_RESULT FAIL items_not_array';
  end if;
  if jsonb_typeof(v_inputs -> 'sales_daily') <> 'array'
     or jsonb_typeof(v_inputs -> 'payments_weekly') <> 'array'
     or jsonb_typeof(v_inputs -> 'payroll_monthly') <> 'array'
     or jsonb_typeof(v_inputs -> 'payables') <> 'array' then
    raise exception 'SMOKE_RESULT FAIL input_lists_not_arrays';
  end if;

  v_today := (v_inputs ->> 'today')::date;

  -- 2. Save settings, then read them back through the read RPC.
  -- Deliberately omit opening_date: the save RPC must stamp today's Vietnam
  -- date so the balance cannot silently look current forever.
  v_result := public.finance_cash_save_settings(jsonb_build_object(
    'opening_cash', 87654321,
    'min_cash', 40000000,
    'b2b_delay_days', 30,
    'other_delay_days', 0,
    'payroll_monthly_override', 25000000,
    'payroll_days', jsonb_build_array(5, 20),
    'pending_max_age_days', 30
  ));
  if not coalesce((v_result ->> 'ok')::boolean, false) then
    raise exception 'SMOKE_RESULT FAIL save_settings_not_ok';
  end if;

  v_inputs := public.finance_cash_forecast_inputs();
  v_settings := v_inputs -> 'settings';

  if (v_settings ->> 'opening_cash')::numeric <> 87654321 then
    raise exception 'SMOKE_RESULT FAIL opening_cash_not_saved';
  end if;
  if (v_settings ->> 'opening_date')::date <> v_today then
    raise exception 'SMOKE_RESULT FAIL opening_date_not_saved';
  end if;
  if (v_settings ->> 'min_cash')::numeric <> 40000000 then
    raise exception 'SMOKE_RESULT FAIL min_cash_not_saved';
  end if;
  if (v_settings ->> 'payroll_monthly_override')::numeric <> 25000000 then
    raise exception 'SMOKE_RESULT FAIL payroll_override_not_saved';
  end if;
  if jsonb_array_length(v_settings -> 'payroll_days') <> 2 then
    raise exception 'SMOKE_RESULT FAIL payroll_days_not_saved';
  end if;

  -- 3. Save one expected item, then read it back.
  v_result := public.finance_cash_save_item(
    p_label => 'SMOKE forecast item',
    p_direction => 'in',
    p_amount => 1234567,
    p_due_date => v_today + 3,
    p_repeat => 'monthly'
  );
  if not coalesce((v_result ->> 'ok')::boolean, false) then
    raise exception 'SMOKE_RESULT FAIL save_item_not_ok';
  end if;

  v_item_id := (v_result ->> 'id')::uuid;
  if v_item_id is null then
    raise exception 'SMOKE_RESULT FAIL save_item_missing_id';
  end if;

  v_inputs := public.finance_cash_forecast_inputs();
  if not exists (
    select 1
    from jsonb_array_elements(v_inputs -> 'items') as item
    where (item ->> 'id')::uuid = v_item_id
      and item ->> 'label' = 'SMOKE forecast item'
      and item ->> 'direction' = 'in'
      and (item ->> 'amount')::numeric = 1234567
      and item ->> 'repeat' = 'monthly'
      and (item ->> 'due_date')::date = v_today + 3
  ) then
    raise exception 'SMOKE_RESULT FAIL item_not_read_back';
  end if;

  -- 4. Soft delete hides the item from the read RPC.
  v_result := public.finance_cash_delete_item(v_item_id);
  if not coalesce((v_result ->> 'ok')::boolean, false) then
    raise exception 'SMOKE_RESULT FAIL delete_item_not_ok';
  end if;

  v_inputs := public.finance_cash_forecast_inputs();
  if exists (
    select 1
    from jsonb_array_elements(v_inputs -> 'items') as item
    where (item ->> 'id')::uuid = v_item_id
  ) then
    raise exception 'SMOKE_RESULT FAIL soft_deleted_item_still_visible';
  end if;

  select count(*)
  into v_count
  from public.finance_cash_items
  where id = v_item_id
    and deleted_at is not null;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL soft_delete_not_recorded';
  end if;

  -- 5. Payroll is totals only, never per employee.
  if exists (
    select 1
    from jsonb_array_elements(v_inputs -> 'payroll_monthly') as payroll
    where payroll ? 'employee_name'
       or payroll ? 'employee_code'
       or payroll ? 'employee_id'
       or not (payroll ? 'month')
       or not (payroll ? 'amount')
  ) then
    raise exception 'SMOKE_RESULT FAIL payroll_monthly_has_employee_fields';
  end if;

  -- 6. anon cannot execute any new function.
  if has_function_privilege(
    'anon', 'public.finance_cash_forecast_inputs()', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_read_inputs';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_cash_save_settings(jsonb)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_save_settings';
  end if;
  if has_function_privilege(
    'anon',
    'public.finance_cash_save_item(uuid,text,text,numeric,date,text)',
    'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_save_item';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_cash_delete_item(uuid)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_delete_item';
  end if;

  -- 7. authenticated is select-only on both new tables.
  if has_table_privilege('anon', 'public.finance_cash_settings', 'SELECT')
     or has_table_privilege('anon', 'public.finance_cash_items', 'SELECT') then
    raise exception 'SMOKE_RESULT FAIL anon_can_select_tables';
  end if;
  if has_table_privilege('authenticated', 'public.finance_cash_settings', 'INSERT')
     or has_table_privilege('authenticated', 'public.finance_cash_settings', 'UPDATE')
     or has_table_privilege('authenticated', 'public.finance_cash_settings', 'DELETE') then
    raise exception 'SMOKE_RESULT FAIL authenticated_can_write_settings';
  end if;
  if has_table_privilege('authenticated', 'public.finance_cash_items', 'INSERT')
     or has_table_privilege('authenticated', 'public.finance_cash_items', 'UPDATE')
     or has_table_privilege('authenticated', 'public.finance_cash_items', 'DELETE') then
    raise exception 'SMOKE_RESULT FAIL authenticated_can_write_items';
  end if;

  select relrowsecurity into v_rls
  from pg_class
  where oid = 'public.finance_cash_settings'::regclass;
  if v_rls is not true then
    raise exception 'SMOKE_RESULT FAIL settings_rls_disabled';
  end if;

  select relrowsecurity into v_rls
  from pg_class
  where oid = 'public.finance_cash_items'::regclass;
  if v_rls is not true then
    raise exception 'SMOKE_RESULT FAIL items_rls_disabled';
  end if;

  raise notice 'SMOKE PASS';
end;
$$;

rollback;
