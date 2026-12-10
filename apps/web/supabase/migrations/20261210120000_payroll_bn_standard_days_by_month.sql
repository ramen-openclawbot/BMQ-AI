-- ============================================================================
-- Công chuẩn theo số ngày trong tháng (kế toán Dũng, owner duyệt 2026-12-10)
--   * tháng 31 ngày → 27 công; tháng 30 ngày (và ngắn hơn) → 26 công;
--   * áp cho mọi nhóm trừ Văn phòng (giữ giá trị đang có);
--   * kỳ mới (đủ 1 tháng dương lịch) tự lấy theo quy tắc khi được tạo;
--   * sửa dữ liệu kỳ đang mở T11/2026 (26) và T12/2026 (27, thêm Giao hàng).
-- Kỳ đã chốt (locked) không bị đụng. Sửa tay sau khi tạo kỳ vẫn giữ nguyên.
-- ============================================================================

create or replace function public.payroll_bn_month_standard_days(p_from date, p_to date)
returns integer
language sql
immutable
as $$
  select case
    when p_from = date_trunc('month', p_from)::date
     and p_to = (date_trunc('month', p_from) + interval '1 month - 1 day')::date
    then case when extract(day from p_to)::int >= 31 then 27 else 26 end
    else null
  end;
$$;

create or replace function public.payroll_bn_apply_month_standard_days(
  p_map jsonb,
  p_days integer
)
returns jsonb
language sql
immutable
as $$
  select coalesce(p_map, '{}'::jsonb)
    || jsonb_build_object(
      'Bếp bánh', p_days,
      'Bếp Tân Tạo', p_days,
      'Bán hàng', p_days,
      'Kho BN', p_days,
      'Giao hàng', p_days
    );
$$;

create or replace function public.payroll_bn_period_standard_days_default()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_days integer := public.payroll_bn_month_standard_days(new.date_from, new.date_to);
begin
  if v_days is not null then
    new.standard_days_by_group := public.payroll_bn_apply_month_standard_days(new.standard_days_by_group, v_days);
    new.default_standard_days := v_days;
  end if;
  return new;
end;
$$;

drop trigger if exists payroll_bn_period_standard_days_default on public.payroll_bn_periods;
create trigger payroll_bn_period_standard_days_default
before insert on public.payroll_bn_periods
for each row execute function public.payroll_bn_period_standard_days_default();

-- Open full-month periods from November 2026 on (T11 = 26, T12 = 27).
update public.payroll_bn_periods p
set standard_days_by_group = public.payroll_bn_apply_month_standard_days(
      p.standard_days_by_group,
      public.payroll_bn_month_standard_days(p.date_from, p.date_to)
    ),
    default_standard_days = public.payroll_bn_month_standard_days(p.date_from, p.date_to)
where p.status not in ('locked', 'closed')
  and p.date_from >= date '2026-11-01'
  and public.payroll_bn_month_standard_days(p.date_from, p.date_to) is not null;
