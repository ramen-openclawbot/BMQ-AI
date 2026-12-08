-- ============================================================================
-- Rollback-only smoke test for 20261208120000_payroll_bn_group_ban_hang.sql
-- Owner 2026-12-08
--
-- Run against the linked Supabase project AFTER the migration is applied:
--
--   supabase db query --linked -f apps/web/supabase/tests/payroll_bn_ban_hang_smoke.sql
--
-- It creates a throwaway T12/2026 period and a Bán hàng employee, verifies
-- that no attendance gate is created automatically, enables the gate at the
-- 91 Bùi Viện site through set_payroll_bn_attendance_gate (service_role claims),
-- checks that unknown/inactive sites are rejected, and checks that the manager
-- list exposes at least the four active geofences. Everything is rolled back
-- by the final RAISE EXCEPTION; SMOKE_RESULT reports passed/total/failures.
-- ============================================================================
begin;

create temp table smoke_log(step text, ok boolean, detail text) on commit drop;
grant all on smoke_log to service_role;

-- Owner identity used only for auth.uid(); service_role performs the writes.
insert into auth.users (id, instance_id, aud, role, email) values
  ('b0000000-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'smoke-ban-hang-owner@bmq.invalid');
insert into public.user_roles (user_id, role) values
  ('b0000000-0000-4000-8000-000000000001', 'owner');

set local role service_role;
set local request.jwt.claim.role = 'service_role';
set local request.jwt.claim.sub = 'b0000000-0000-4000-8000-000000000001';
set local request.jwt.claims = '{"sub":"b0000000-0000-4000-8000-000000000001","role":"service_role"}';

do $$
declare
  v_period uuid;
  v_site uuid;
  v_inactive uuid;
  v_gate jsonb;
  v_gate_site uuid;
  v_sites integer;
  v_auto integer;
  v_kitchen jsonb;
begin
  insert into public.payroll_bn_periods(
    period_code,
    period_name,
    date_from,
    date_to,
    standard_days_by_group
  ) values (
    'SMOKE.BH.T12.20261208',
    'Smoke kỳ lương T12/2026 — Bán hàng',
    date '2026-12-01',
    date '2026-12-31',
    jsonb_build_object('Bếp bánh', 26, 'Bán hàng', 26)
  )
  returning id into v_period;

  insert into public.payroll_bn_period_employees(
    period_id,
    employee_code,
    employee_name,
    group_name,
    employment_type,
    monthly_salary
  ) values (
    v_period,
    'SMOKE-BH-01',
    'Smoke Bán hàng',
    'Bán hàng',
    'official',
    8000000
  );
  insert into smoke_log values ('Bán hàng employee saved', true, null);

  select count(*) into v_auto
  from public.payroll_bn_attendance_gates
  where employee_code = 'SMOKE-BH-01';
  insert into smoke_log values ('no automatic attendance gate for Bán hàng', v_auto = 0, v_auto::text);

  select id into v_site
  from public.attendance_geofence_locations
  where code = 'kiosk_hcm001_bv'
    and active is true;
  insert into smoke_log values ('91 Bùi Viện site exists', v_site is not null, v_site::text);

  v_gate := public.set_payroll_bn_attendance_gate('SMOKE-BH-01', true, v_site);
  v_gate_site := (v_gate -> 'gate' ->> 'geofence_location_id')::uuid;
  insert into smoke_log values (
    'gate set to 91 Bùi Viện',
    coalesce(v_gate_site = v_site, false)
      and coalesce((v_gate -> 'gate' ->> 'enabled')::boolean, false),
    v_gate::text
  );

  begin
    perform public.set_payroll_bn_attendance_gate(
      'SMOKE-BH-01',
      true,
      '00000000-0000-4000-8000-0000000000ff'::uuid
    );
    insert into smoke_log values ('unknown site rejected', false, 'accepted');
  exception when sqlstate '22023' then
    insert into smoke_log values ('unknown site rejected', true, sqlerrm);
  end;

  insert into public.attendance_geofence_locations(
    code,
    name,
    location_type,
    latitude,
    longitude,
    accepted_radius_m,
    active
  ) values (
    'smoke_inactive_bh',
    'Smoke inactive site',
    'warehouse',
    null,
    null,
    20,
    false
  );
  select id into v_inactive
  from public.attendance_geofence_locations
  where code = 'smoke_inactive_bh';

  begin
    perform public.set_payroll_bn_attendance_gate('SMOKE-BH-01', true, v_inactive);
    insert into smoke_log values ('inactive site rejected', false, 'accepted');
  exception when sqlstate '22023' then
    insert into smoke_log values ('inactive site rejected', true, sqlerrm);
  end;

  select jsonb_array_length(
    public.list_payroll_bn_attendance(date '2026-12-01', date '2026-12-31') -> 'sites'
  ) into v_sites;
  insert into smoke_log values ('list returns at least 4 active sites', coalesce(v_sites >= 4, false), v_sites::text);

  select public.list_payroll_bn_attendance(date '2026-12-01', date '2026-12-31') -> 'site'
  into v_kitchen;
  insert into smoke_log values (
    'kitchen_q7 site stays unchanged',
    coalesce(v_kitchen ->> 'code' = 'kitchen_q7', false),
    v_kitchen::text
  );
end $$;

reset role;

do $$
declare
  v_result jsonb;
begin
  select jsonb_build_object(
    'passed', count(*) filter (where ok),
    'total', count(*),
    'failed', coalesce(jsonb_agg(step order by step) filter (where not ok), '[]'::jsonb)
  )
  into v_result
  from smoke_log;

  raise exception 'SMOKE_RESULT %', v_result;
end $$;
