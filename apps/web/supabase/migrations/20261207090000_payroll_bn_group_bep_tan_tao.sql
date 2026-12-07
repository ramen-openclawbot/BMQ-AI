-- ============================================================================
-- Migration: Nhóm lương Bếp Tân Tạo (owner 2026-12-07)
--
-- Adds the fifth payroll group without moving any existing employee:
--   * widens payroll_bn_period_employees_group_check;
--   * gives open periods the Bếp bánh standard days for the new group;
--   * appends the group to the shift-settings eligible list (managers still
--     have to assign shifts explicitly);
--   * re-creates the auto attendance gate so a new Bếp Tân Tạo employee gets
--     an enabled gate at the first location named like '%Tân Tạo%'. Bếp bánh
--     and Kho BN keep using 'Bếp Q7' exactly as before.
--
-- This migration is not applied to production by this file.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Employee catalogue: allow the new group.
-- ---------------------------------------------------------------------------
alter table public.payroll_bn_period_employees
  drop constraint if exists payroll_bn_period_employees_group_check;
alter table public.payroll_bn_period_employees
  add constraint payroll_bn_period_employees_group_check
  check (group_name in ('Văn phòng', 'Bếp bánh', 'Kho BN', 'Giao hàng', 'Bếp Tân Tạo'));

-- ---------------------------------------------------------------------------
-- 2) Open periods: Bếp Tân Tạo gets the same standard days as Bếp bánh in
--    that period (live T11/T12 use 27), 26 when Bếp bánh has no value. Every
--    other key in standard_days_by_group stays untouched.
-- ---------------------------------------------------------------------------
update public.payroll_bn_periods
set standard_days_by_group =
  coalesce(standard_days_by_group, '{}'::jsonb)
  || jsonb_build_object('Bếp Tân Tạo', coalesce(standard_days_by_group -> 'Bếp bánh', '26'::jsonb))
where status not in ('locked', 'closed')
  and not (coalesce(standard_days_by_group, '{}'::jsonb) ? 'Bếp Tân Tạo');

-- ---------------------------------------------------------------------------
-- 3) Shift settings: append the group at the end if missing. Existing groups
--    and their order are preserved; the guard makes the update idempotent.
-- ---------------------------------------------------------------------------
update public.payroll_bn_shift_settings
set eligible_groups = coalesce(eligible_groups, '{}'::text[]) || array['Bếp Tân Tạo']::text[]
where id
  and not ('Bếp Tân Tạo' = any (coalesce(eligible_groups, '{}'::text[])));

-- ---------------------------------------------------------------------------
-- 4) Auto attendance gate: same behavior as 20261203150000 for Bếp bánh /
--    Kho BN ('Bếp Q7'), new behavior for Bếp Tân Tạo ('%Tân Tạo%').
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_auto_attendance_gate()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_location uuid;
begin
  if new.group_name not in ('Bếp bánh', 'Kho BN', 'Bếp Tân Tạo') then
    return new;
  end if;
  if exists (select 1 from public.payroll_bn_attendance_gates g where g.employee_code = new.employee_code) then
    return new;
  end if;

  if new.group_name = 'Bếp Tân Tạo' then
    select l.id into v_location
    from public.attendance_geofence_locations l
    where l.name ilike '%Tân Tạo%'
    order by l.created_at
    limit 1;
  else
    select l.id into v_location
    from public.attendance_geofence_locations l
    where l.name = 'Bếp Q7'
    order by l.created_at
    limit 1;
  end if;

  if v_location is null then
    return new;
  end if;

  insert into public.payroll_bn_attendance_gates(employee_code, enabled, geofence_location_id, updated_by)
  values (new.employee_code, true, v_location, auth.uid())
  on conflict (employee_code) do nothing;

  return new;
end;
$$;

revoke all on function public.payroll_bn_auto_attendance_gate() from public, anon, authenticated;

drop trigger if exists payroll_bn_auto_attendance_gate on public.payroll_bn_period_employees;
create trigger payroll_bn_auto_attendance_gate
after insert or update of group_name on public.payroll_bn_period_employees
for each row execute function public.payroll_bn_auto_attendance_gate();
