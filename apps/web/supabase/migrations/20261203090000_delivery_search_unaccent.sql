-- ============================================================================
-- Migration: Tìm khách giao hàng không phân biệt dấu (owner 2026-12-03)
--
-- "Mam no" must find "Mầm non". The unaccent extension is not installed, so a
-- small immutable fold (lower + Vietnamese diacritics → ASCII) is used on both
-- the query and customer name/address. Redefines only
-- search_delivery_destinations (copied from 20261202150000).
-- ============================================================================

create or replace function public.delivery_fold_vi(p text)
returns text
language sql
immutable
parallel safe
set search_path = public
as $$
  select translate(lower(coalesce(p, '')), 'àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ', 'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd');
$$;

revoke all on function public.delivery_fold_vi(text) from public, anon, authenticated;
grant execute on function public.delivery_fold_vi(text) to authenticated, service_role;

create or replace function public.search_delivery_destinations(
  p_query text,
  p_limit integer default 20
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_query text := btrim(coalesce(p_query, ''));
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 100);
  v_pattern text;
  v_rows jsonb;
begin
  if not public.delivery_can_view(v_uid) then
    raise exception 'insufficient_privilege: payroll view required' using errcode = '42501';
  end if;

  if length(v_query) < 2 then
    raise exception 'delivery_search_query_too_short' using errcode = '22023';
  end if;

  -- Escape LIKE metacharacters so a literal % or _ is searched, not a wildcard.
  v_pattern := '%' || replace(
    replace(
      replace(public.delivery_fold_vi(v_query), E'\\', E'\\\\'),
      '%', E'\\%'
    ),
    '_', E'\\_'
  ) || '%';

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', s.id,
      'customer_name', s.customer_name,
      'address', s.address,
      'customer_group', s.customer_group,
      'has_location', (s.location_lat is not null and s.location_lng is not null),
      'employee_code', s.employee_code,
      'weekdays', s.weekdays,
      'active', s.active
    )
    order by s.customer_name, s.id
  ), '[]'::jsonb)
  into v_rows
  from (
    select
      c.id,
      c.customer_name,
      c.address,
      c.customer_group,
      c.location_lat,
      c.location_lng,
      a.employee_code,
      a.weekdays,
      a.active
    from public.mini_crm_customers c
    left join public.delivery_destination_assignments a
      on a.destination_customer_id = c.id
    where c.is_active = true
      and (
        public.delivery_fold_vi(c.customer_name) like v_pattern
        or public.delivery_fold_vi(coalesce(c.address, '')) like v_pattern
      )
    order by c.customer_name, c.id
    limit v_limit
  ) s;

  return v_rows;
end;
$$;
