-- ============================================================================
-- Rollback-only smoke test for report attendance (owner 2026-12-09)
--
-- Run against a database where 20261209100000_report_attendance.sql has been
-- applied. Everything happens inside one transaction and the final statement
-- raises SMOKE_RESULT, so psql aborts and rolls the whole fixture back.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f report_attendance_smoke.sql
--
-- Asserts:
--   * the live payslip attendance function body is byte-for-byte unchanged;
--   * one payslip punch via the existing RPC is still accepted;
--   * one report punch is accepted and a duplicate is already_recorded;
--   * a report device hash mismatch is rejected without touching the ledger
--     with an accepted event.
--
-- No row is committed and no real employee/kiosk data is modified.
-- ============================================================================
begin;

do $smoke$
declare
  v_suffix text := substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
  v_report_employee text := 'SMOKE-RPT-' || upper(v_suffix);
  v_payslip_employee text := 'SMOKE-PSP-' || upper(v_suffix);
  v_report_phone text := '849' || lpad((floor(random() * 100000000))::bigint::text, 8, '0');
  v_payslip_phone text := '848' || lpad((floor(random() * 100000000))::bigint::text, 8, '0');
  v_location uuid := gen_random_uuid();
  v_staff uuid := gen_random_uuid();
  v_report_session uuid := gen_random_uuid();
  v_payslip_session uuid := gen_random_uuid();
  v_site uuid := gen_random_uuid();
  v_consent_version text;
  v_report_device text := repeat('a', 64);
  v_payslip_device text := repeat('b', 64);
  v_mismatch_device text := repeat('c', 64);
  v_prosrc_md5 text;
  v_report jsonb;
  v_report_dup jsonb;
  v_report_mismatch jsonb;
  v_payslip jsonb;
  v_summary jsonb;
begin
  -- 1) The live payslip function must still be the deployed 20261112090000 body.
  select md5(p.prosrc) into v_prosrc_md5
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.proname = 'record_payroll_bn_attendance_event'
    and p.pronargs = 10;

  if v_prosrc_md5 is distinct from 'fd4aba66d80cdcd5a26517a266b5ae49' then
    raise exception 'payslip attendance function body changed: %', v_prosrc_md5;
  end if;

  -- 2) Fixture: two payroll employees, one 70 m site, gates and consent.
  insert into public.payroll_bn_employee_contacts(
    employee_code,
    phone_normalized,
    active
  ) values
    (v_report_employee, v_report_phone, true),
    (v_payslip_employee, v_payslip_phone, true);

  insert into public.kiosk_report_locations(
    id,
    location_code,
    location_name,
    active
  ) values (
    v_location,
    'SMOKE-' || upper(v_suffix),
    'Smoke test kiosk',
    true
  );

  insert into public.kiosk_report_staff(
    id,
    full_name,
    phone_raw,
    phone_normalized,
    location_id,
    monthly_salary_vnd,
    active,
    payroll_employee_code
  ) values (
    v_staff,
    'Smoke test report staff',
    v_report_phone,
    v_report_phone,
    v_location,
    0,
    true,
    v_report_employee
  );

  insert into public.attendance_geofence_locations(
    id,
    code,
    name,
    location_type,
    latitude,
    longitude,
    accepted_radius_m,
    active
  ) values (
    v_site,
    'smoke_report_' || v_suffix,
    'Smoke test site',
    'kitchen',
    10.700000,
    106.700000,
    70,
    true
  );

  insert into public.payroll_bn_attendance_gates(
    employee_code,
    enabled,
    geofence_location_id
  ) values
    (v_report_employee, true, v_site),
    (v_payslip_employee, true, v_site);

  select current_version into v_consent_version
  from public.payroll_bn_attendance_consent_config
  where id is true;

  insert into public.payroll_bn_attendance_consents(
    employee_code,
    consent_version,
    accepted_at,
    device_hash,
    user_agent_family
  ) values
    (
      v_report_employee,
      coalesce(v_consent_version, '2026-11-09'),
      now(),
      v_report_device,
      'other'
    ),
    (
      v_payslip_employee,
      coalesce(v_consent_version, '2026-11-09'),
      now(),
      v_payslip_device,
      'other'
    );

  insert into public.kiosk_report_sessions(
    id,
    staff_id,
    location_id,
    actor_type,
    token_hash,
    device_hash,
    expires_at
  ) values (
    v_report_session,
    v_staff,
    v_location,
    'report_staff',
    'smoke-report-' || v_suffix,
    v_report_device,
    now() + interval '1 hour'
  );

  insert into public.payroll_bn_payslip_sessions(
    id,
    token_hash,
    employee_code,
    device_hash,
    expires_at
  ) values (
    v_payslip_session,
    'smoke-payslip-' || v_suffix,
    v_payslip_employee,
    v_payslip_device,
    now() + interval '1 hour'
  );

  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);

  -- 3) Report path: accepted, then duplicate, then device mismatch.
  v_report := public.record_kiosk_report_attendance_event(
    v_report_employee,
    'in',
    v_report_device,
    v_report_session,
    10.700000,
    106.700000,
    5,
    now(),
    v_report_employee || '/in.jpg',
    'other'
  );

  if v_report ->> 'decision' is distinct from 'accepted' then
    raise exception 'report check-in was not accepted: %', v_report;
  end if;

  v_report_dup := public.record_kiosk_report_attendance_event(
    v_report_employee,
    'in',
    v_report_device,
    v_report_session,
    10.700000,
    106.700000,
    5,
    now(),
    v_report_employee || '/in-2.jpg',
    'other'
  );

  if v_report_dup ->> 'reason_code' is distinct from 'already_recorded' then
    raise exception 'duplicate report check-in was not idempotent: %', v_report_dup;
  end if;

  v_report_mismatch := public.record_kiosk_report_attendance_event(
    v_report_employee,
    'out',
    v_mismatch_device,
    v_report_session,
    10.700000,
    106.700000,
    5,
    now(),
    v_report_employee || '/out-mismatch.jpg',
    'other'
  );

  if v_report_mismatch ->> 'reason_code' is distinct from 'device_mismatch' then
    raise exception 'report device mismatch was not rejected: %', v_report_mismatch;
  end if;

  if not exists (
    select 1
    from public.payroll_bn_attendance_events e
    where e.id = (v_report ->> 'event_id')::uuid
      and e.report_session_id = v_report_session
      and e.session_id is null
      and e.decision = 'accepted'
  ) then
    raise exception 'accepted report event did not keep the report session/plain uuid contract';
  end if;

  -- The existing immutability trigger must still reject ledger mutations.
  begin
    update public.payroll_bn_attendance_events
    set decision = 'rejected'
    where id = (v_report ->> 'event_id')::uuid;
    raise exception 'attendance ledger mutation was allowed' using errcode = 'P0001';
  exception
    when sqlstate '45000' then null;
  end;

  -- 4) Payslip path: the existing RPC still accepts one punch for its own
  --    employee, session and device.
  v_payslip := public.record_payroll_bn_attendance_event(
    v_payslip_employee,
    'in',
    v_payslip_device,
    v_payslip_session,
    10.700000,
    106.700000,
    5,
    now(),
    v_payslip_employee || '/in.jpg',
    'other'
  );

  if v_payslip ->> 'decision' is distinct from 'accepted' then
    raise exception 'payslip check-in regressed: %', v_payslip;
  end if;

  if not exists (
    select 1
    from public.payroll_bn_attendance_events e
    where e.id = (v_payslip ->> 'event_id')::uuid
      and e.session_id = v_payslip_session
      and e.decision = 'accepted'
  ) then
    raise exception 'payslip event did not keep its session_id contract';
  end if;

  -- 5) The payslip body must still match after both calls.
  select md5(p.prosrc) into v_prosrc_md5
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.proname = 'record_payroll_bn_attendance_event'
    and p.pronargs = 10;

  if v_prosrc_md5 is distinct from 'fd4aba66d80cdcd5a26517a266b5ae49' then
    raise exception 'payslip attendance function body changed after smoke calls: %', v_prosrc_md5;
  end if;

  v_summary := jsonb_build_object(
    'ok', true,
    'payslip_function_md5', v_prosrc_md5,
    'report_employee', v_report_employee,
    'report_decision', v_report ->> 'decision',
    'report_duplicate', v_report_dup ->> 'reason_code',
    'report_device_mismatch', v_report_mismatch ->> 'reason_code',
    'payslip_decision', v_payslip ->> 'decision'
  );

  perform set_config('bmq.smoke_result', v_summary::text, true);
end;
$smoke$;

do $$ begin raise exception 'SMOKE_RESULT %', current_setting('bmq.smoke_result', true); end $$;
