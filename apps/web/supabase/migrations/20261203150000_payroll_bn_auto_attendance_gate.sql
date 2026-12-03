-- ============================================================================
-- Migration: Tự bật chấm công cho nhân viên mới Bếp bánh / Kho BN (owner 2026-12-03)
--
-- A new payroll_bn_period_employees row (or a move into one of these groups)
-- gets an enabled payroll_bn_attendance_gates row at the 'Bếp Q7' geofence
-- when the employee has no gate yet. An existing gate (including one turned
-- off on purpose) is never changed. Writes go through the existing gate audit
-- trigger.
-- ============================================================================

create or replace function public.payroll_bn_auto_attendance_gate()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_location uuid;
begin
  if new.group_name not in ('Bếp bánh', 'Kho BN') then
    return new;
  end if;
  if exists (select 1 from public.payroll_bn_attendance_gates g where g.employee_code = new.employee_code) then
    return new;
  end if;

  select l.id into v_location
  from public.attendance_geofence_locations l
  where l.name = 'Bếp Q7'
  order by l.created_at
  limit 1;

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
