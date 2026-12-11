-- ============================================================================
-- Migration: Chi lương — phạm vi Bếp Q7 và Bếp Tân Tạo
--
-- A salary payout now belongs to one scope:
--   q7      -> payroll_bn groups 'Bếp bánh' + 'Kho BN'
--   tan_tao -> payroll_bn groups 'Bếp Tân Tạo' + 'Giao hàng'
--
-- Other groups (Văn phòng, Bán hàng) and payslips with a null group_name are
-- intentionally outside both payroll scopes; the existing manual "Lương lẻ"
-- payout flow remains the way to pay them.
--
-- This migration:
--   (1) adds public.salary_payouts.scope (default 'q7', check q7|tan_tao) and
--       backfills every existing payout as 'q7'; the live uniqueness becomes
--       (payroll_period_id, scope), so one period can have one Q7 and one
--       Tân Tạo payout while cancelled payouts stay re-creatable;
--   (2) adds the immutable helper public.salary_payout_scope_groups(text);
--   (3) replaces list_salary_payout_period_lines with a 2-argument version
--       (p_scope default 'q7');
--   (4) replaces list_salary_payout_periods (new has_q7/has_tan_tao columns);
--   (5) replaces create_salary_payout with a 4-argument version (p_scope
--       default 'q7') that filters every published-payslip read by scope and
--       skips employees already handled (line or prior exclusion) by another
--       live payout of the same period, so legacy/group-change payouts cannot
--       pay one person twice or silently reverse an old exclusion;
--   (6) replaces get_salary_payout so the header also returns the stored scope.
--
-- payroll_bn_payslips / payroll_bn_* are only read, never modified. Every
-- existing permission check, error message, SECURITY DEFINER, search_path and
-- grant of the previous definitions is preserved. The Zalo body keeps naming
-- the payout number, period and employee count and now also names the scope.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Scope on salary_payouts, backfill and per-(period, scope) uniqueness.
-- ---------------------------------------------------------------------------
alter table public.salary_payouts
  add column if not exists scope text not null default 'q7';

update public.salary_payouts
set scope = 'q7'
where scope is null;

alter table public.salary_payouts
  alter column scope set default 'q7';

alter table public.salary_payouts
  alter column scope set not null;

alter table public.salary_payouts
  drop constraint if exists salary_payouts_scope_check;

alter table public.salary_payouts
  add constraint salary_payouts_scope_check
  check (scope in ('q7', 'tan_tao'));

comment on column public.salary_payouts.scope is
  'Salary payout scope: q7 = Bếp bánh + Kho BN, tan_tao = Bếp Tân Tạo + Giao hàng. Existing payouts were backfilled as q7.';

-- One live (non-cancelled) payout per period and scope. Cancelled payouts are
-- excluded so "Huỷ phiếu" can still be re-created, as before.
create unique index if not exists uq_salary_payouts_period_scope_live
  on public.salary_payouts (payroll_period_id, scope)
  where status <> 'cancelled';

-- ---------------------------------------------------------------------------
-- 2. Immutable scope -> payroll_bn group names helper.
-- ---------------------------------------------------------------------------
create or replace function public.salary_payout_scope_groups(p_scope text)
returns text[]
language plpgsql
immutable
set search_path = public, pg_temp
as $$
begin
  if p_scope = 'q7' then
    return array['Bếp bánh', 'Kho BN']::text[];
  end if;
  if p_scope = 'tan_tao' then
    return array['Bếp Tân Tạo', 'Giao hàng']::text[];
  end if;
  raise exception 'invalid_scope' using errcode = '22023';
end;
$$;

revoke all on function public.salary_payout_scope_groups(text) from public, anon;
grant execute on function public.salary_payout_scope_groups(text) to authenticated, service_role;

comment on function public.salary_payout_scope_groups(text) is
  'Immutable salary-payout scope mapping: q7 -> {Bếp bánh, Kho BN}, tan_tao -> {Bếp Tân Tạo, Giao hàng}; any other value raises invalid_scope (22023).';

-- ---------------------------------------------------------------------------
-- 3. Zalo message builder: name the scope when the payout belongs to a
--    payroll_bn period. Manual payouts (payroll_period_id is null) keep their
--    previous body byte-for-byte. Still never prints an amount.
-- ---------------------------------------------------------------------------
create or replace function public.build_finance_zalo_salary_payout_message(
  p_payout_id uuid,
  p_event_type text
)
returns text
language plpgsql
security definer
stable
set search_path = public, pg_temp
as $$
declare
  v_sp public.salary_payouts%rowtype;
  v_link text;
  v_title text;
begin
  select * into v_sp from public.salary_payouts where id = p_payout_id;
  if not found then
    return null;
  end if;

  v_link := 'https://ai.banhmique.vn/salary-payouts/' || v_sp.id::text;

  if p_event_type = 'salary_payout_created' then
    v_title := '💰 CHI LƯƠNG';
  elsif p_event_type = 'salary_payout_advanced' then
    v_title := '💵 CHI LƯƠNG — ĐÃ NHẬN TIỀN MẶT';
  elsif p_event_type = 'salary_payout_completed' then
    v_title := '✅ CHI LƯƠNG — HOÀN TẤT';
  else
    return null;
  end if;

  -- Intentionally no amount line: only the payout number, period name, scope,
  -- employee count and the detail link.
  return concat_ws(
    E'\n',
    v_title,
    '',
    'Mã phiếu: ' || v_sp.payout_number,
    'Kỳ lương: ' || v_sp.period_name,
    case
      when v_sp.payroll_period_id is not null then
        'Nhóm: ' || case
          when v_sp.scope = 'tan_tao' then 'Bếp Tân Tạo'
          else 'Bếp Q7'
        end
      else null
    end,
    'Số nhân viên: ' || v_sp.employee_count::text,
    '',
    'Xem chi tiết: ' || v_link
  );
end;
$$;

revoke all on function public.build_finance_zalo_salary_payout_message(uuid, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. list_salary_payout_periods — return type changes, so drop and recreate.
-- ---------------------------------------------------------------------------
drop function if exists public.list_salary_payout_periods();

create or replace function public.list_salary_payout_periods()
returns table (
  period_id uuid,
  period_name text,
  published_at timestamptz,
  has_q7 boolean,
  has_tan_tao boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not (
    v_uid is not null
    and (
      public.has_role(v_uid, 'owner')
      or public.has_module_permission(v_uid, 'salary_cash', 'edit')
      or public.has_module_permission(v_uid, 'salary_cash', 'view')
    )
  ) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  return query
  select
    p.period_id,
    max(p.period_name),
    max(p.published_at),
    coalesce(
      bool_or(p.net_pay > 0 and p.group_name = any(public.salary_payout_scope_groups('q7'))),
      false
    ),
    coalesce(
      bool_or(p.net_pay > 0 and p.group_name = any(public.salary_payout_scope_groups('tan_tao'))),
      false
    )
  from public.payroll_bn_payslips p
  where p.period_id is not null
  group by p.period_id
  order by max(p.published_at) desc nulls last;
end;
$$;

revoke all on function public.list_salary_payout_periods() from public, anon;
grant execute on function public.list_salary_payout_periods() to authenticated, service_role;

comment on function public.list_salary_payout_periods() is
  'Owner / salary_cash: payroll periods (id, name, publish date) plus has_q7/has_tan_tao flags for published payslips with net_pay > 0 in each scope; no employee or amount data.';

-- ---------------------------------------------------------------------------
-- 5. list_salary_payout_period_lines — add p_scope, drop the 1-arg version.
--
-- payroll_bn_payslips is owner-only under RLS, so a salary_cash accountant
-- reads the employees and amounts through this SECURITY DEFINER function. Only
-- the published (net_pay > 0) payslips of the requested period and scope are
-- returned, ordered by employee_code. Employees who already have a line or an
-- exclusion in a live payout of this period are hidden, even when their payslip
-- changed group after that payout: the same period must never pay one person
-- twice, and a prior "đã chi lẻ" exclusion must not be silently reversed.
-- ---------------------------------------------------------------------------
drop function if exists public.list_salary_payout_period_lines(uuid);

create or replace function public.list_salary_payout_period_lines(
  p_period_id uuid,
  p_scope text default 'q7'
)
returns table (employee_code text, employee_name text, net_pay numeric)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not (
    v_uid is not null
    and (
      public.has_role(v_uid, 'owner')
      or public.has_module_permission(v_uid, 'salary_cash', 'edit')
      or public.has_module_permission(v_uid, 'salary_cash', 'view')
    )
  ) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  return query
  select p.employee_code, p.employee_name, p.net_pay
  from public.payroll_bn_payslips p
  where p.period_id = p_period_id
    and p.net_pay > 0
    and p.group_name = any(public.salary_payout_scope_groups(p_scope))
    and not exists (
      select 1
      from public.salary_payouts sp
      join public.salary_payout_lines l on l.payout_id = sp.id
      where sp.payroll_period_id = p_period_id
        and sp.status <> 'cancelled'
        and l.employee_code = p.employee_code
    )
    and not exists (
      select 1
      from public.salary_payouts sp
      join public.salary_payout_exclusions e on e.payout_id = sp.id
      where sp.payroll_period_id = p_period_id
        and sp.status <> 'cancelled'
        and e.employee_code = p.employee_code
    )
  order by p.employee_code;
end;
$$;

revoke all on function public.list_salary_payout_period_lines(uuid, text) from public, anon;
grant execute on function public.list_salary_payout_period_lines(uuid, text) to authenticated, service_role;

comment on function public.list_salary_payout_period_lines(uuid, text) is
  'Owner / salary_cash view|edit: employee_code, employee_name and net_pay of the published payslips (net_pay > 0) of one payroll_bn period and scope (default q7), ordered by employee_code, for the Chi lương exclusion checklist. Employees already in a live payout of the period are omitted so a person is never paid twice.';

-- ---------------------------------------------------------------------------
-- 6. create_salary_payout — same checks plus the scope group filter.
-- ---------------------------------------------------------------------------
drop function if exists public.create_salary_payout(uuid, text);
drop function if exists public.create_salary_payout(uuid, text, jsonb);

create or replace function public.create_salary_payout(
  p_period_id uuid,
  p_idempotency_key text,
  p_exclusions jsonb default '[]'::jsonb,
  p_scope text default 'q7'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_is_service boolean := coalesce(public.material_master_jwt_role(), '') = 'service_role';
  v_key text := nullif(btrim(coalesce(p_idempotency_key, '')), '');
  v_prior jsonb;
  v_period public.payroll_bn_periods%rowtype;
  v_exclusions jsonb := coalesce(p_exclusions, '[]'::jsonb);
  v_groups text[];
  v_scope text;
  v_employee_count integer := 0;
  v_total numeric := 0;
  v_day text;
  v_seq integer;
  v_payout_number text;
  v_payout_id uuid;
  v_attempt integer := 0;
  v_result jsonb;
begin
  if not (
    v_is_service
    or (
      v_actor is not null
      and (
        public.has_role(v_actor, 'owner')
        or public.has_module_permission(v_actor, 'salary_cash', 'edit')
      )
    )
  ) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  if p_period_id is null then
    raise exception 'period_id_required' using errcode = '22023';
  end if;
  if v_key is null then
    raise exception 'idempotency_key_required' using errcode = '22023';
  end if;

  -- Validate the requested scope (and load its groups) before any read.
  v_groups := public.salary_payout_scope_groups(p_scope);
  v_scope := p_scope;

  perform pg_advisory_xact_lock(hashtext('salary_payout_create:' || v_key));
  -- Serialize every create of this period, across scopes, so the
  -- employee-already-paid check below cannot race a second payout. The two-key
  -- advisory lock form keeps this namespace separate from the idempotency key.
  perform pg_advisory_xact_lock(hashtext('salary_payout_period'), hashtext(p_period_id::text));

  -- Idempotent replay, except when the replayed payout was cancelled: then the key
  -- is released so the period can be created again (re-create after Huỷ phiếu).
  select result into v_prior
  from public.salary_payout_idempotency
  where idempotency_key = v_key;
  if found then
    if exists (
      select 1 from public.salary_payouts sp
      where sp.id = nullif(v_prior->>'payout_id', '')::uuid
        and sp.status = 'cancelled'
    ) then
      delete from public.salary_payout_idempotency where idempotency_key = v_key;
    else
      return v_prior || jsonb_build_object('replayed', true);
    end if;
  end if;

  select * into v_period
  from public.payroll_bn_periods
  where id = p_period_id;
  if not found then
    raise exception 'period_not_found' using errcode = 'P0002';
  end if;

  -- Published payslips are the only source; payroll_bn is never modified.
  if not exists (
    select 1
    from public.payroll_bn_payslips p
    where p.period_id = p_period_id
      and p.net_pay > 0
      and p.group_name = any(v_groups)
  ) then
    raise exception 'no_published_payslips' using errcode = 'P0001';
  end if;

  -- At most one live (non-cancelled) payout per period and scope.
  if exists (
    select 1
    from public.salary_payouts sp
    where sp.payroll_period_id = p_period_id
      and sp.scope = v_scope
      and sp.status <> 'cancelled'
  ) then
    raise exception 'payout_already_exists' using errcode = 'P0001';
  end if;

  -- Exclusion payload shape: a jsonb array of objects, each with a non-blank
  -- employee_code text and no duplicate code.
  if jsonb_typeof(v_exclusions) <> 'array' then
    raise exception 'invalid_exclusions' using errcode = '22023', detail = 'not_array';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_exclusions) m
    where jsonb_typeof(m) <> 'object'
       or not (m ? 'employee_code')
       or jsonb_typeof(m->'employee_code') <> 'string'
       or btrim(m->>'employee_code') = ''
  ) then
    raise exception 'invalid_exclusions' using errcode = '22023', detail = 'invalid_item';
  end if;
  if (
    select count(*) <> count(distinct btrim(m->>'employee_code'))
    from jsonb_array_elements(v_exclusions) m
  ) then
    raise exception 'invalid_exclusions' using errcode = '22023', detail = 'duplicate_employee_code';
  end if;

  -- Every reason is required and 3..200 chars after btrim.
  if exists (
    select 1
    from jsonb_array_elements(v_exclusions) m
    where (m ? 'reason' and jsonb_typeof(m->'reason') <> 'string')
       or char_length(btrim(coalesce(m->>'reason', ''))) not between 3 and 200
  ) then
    raise exception 'reason_required' using errcode = '22023';
  end if;

  -- Every excluded code must belong to this period's published snapshot and
  -- this scope.
  if exists (
    select 1
    from jsonb_array_elements(v_exclusions) m
    where not exists (
      select 1
      from public.payroll_bn_payslips p
      where p.period_id = p_period_id
        and p.net_pay > 0
        and p.group_name = any(v_groups)
        and p.employee_code = btrim(m->>'employee_code')
    )
  ) then
    raise exception 'unknown_employee_code' using errcode = '22023';
  end if;

  -- Count/sum only the non-excluded employees of this scope who are not
  -- already handled by a live payout of the period (a line or a prior
  -- exclusion). Skipping them is intentional: the checklist already hides them,
  -- and a legacy all-groups payout may have paid or deliberately excluded them.
  select count(*), coalesce(sum(p.net_pay), 0)
    into v_employee_count, v_total
  from public.payroll_bn_payslips p
  where p.period_id = p_period_id
    and p.net_pay > 0
    and p.group_name = any(v_groups)
    and not exists (
      select 1
      from jsonb_array_elements(v_exclusions) m
      where btrim(m->>'employee_code') = p.employee_code
    )
    and not exists (
      select 1
      from public.salary_payouts sp
      join public.salary_payout_lines l on l.payout_id = sp.id
      where sp.payroll_period_id = p_period_id
        and sp.status <> 'cancelled'
        and l.employee_code = p.employee_code
    )
    and not exists (
      select 1
      from public.salary_payouts sp
      join public.salary_payout_exclusions e on e.payout_id = sp.id
      where sp.payroll_period_id = p_period_id
        and sp.status <> 'cancelled'
        and e.employee_code = p.employee_code
    );

  if v_employee_count < 1 then
    raise exception 'no_employees_left' using errcode = 'P0001';
  end if;

  -- SAL-YYMMDD-NN under an advisory lock, with a retry on a rare collision.
  v_day := to_char((now() at time zone 'Asia/Ho_Chi_Minh'), 'YYMMDD');
  perform pg_advisory_xact_lock(hashtext('salary_payout_number:' || v_day));

  loop
    v_attempt := v_attempt + 1;
    select coalesce(max(right(sp.payout_number, 2)::integer), 0) + 1
      into v_seq
    from public.salary_payouts sp
    where sp.payout_number like 'SAL-' || v_day || '-%';
    v_payout_number := 'SAL-' || v_day || '-' || lpad(v_seq::text, 2, '0');

    begin
      insert into public.salary_payouts (
        payout_number,
        payroll_period_id,
        period_name,
        employee_count,
        total_amount,
        status,
        scope,
        created_by
      ) values (
        v_payout_number,
        p_period_id,
        v_period.period_name,
        v_employee_count,
        v_total,
        'pending',
        v_scope,
        v_actor
      )
      returning id into v_payout_id;
      exit;
    exception when unique_violation then
      -- A concurrent create for the same (period, scope) is the new unique
      -- index, not a payout-number collision: keep the existing error message.
      if exists (
        select 1
        from public.salary_payouts sp
        where sp.payroll_period_id = p_period_id
          and sp.scope = v_scope
          and sp.status <> 'cancelled'
      ) then
        raise exception 'payout_already_exists' using errcode = 'P0001';
      end if;
      if v_attempt >= 5 then
        raise;
      end if;
    end;
  end loop;

  insert into public.salary_payout_lines (
    payout_id, employee_code, employee_name, net_pay
  )
  select
    v_payout_id, p.employee_code, p.employee_name, p.net_pay
  from public.payroll_bn_payslips p
  where p.period_id = p_period_id
    and p.net_pay > 0
    and p.group_name = any(v_groups)
    and not exists (
      select 1
      from jsonb_array_elements(v_exclusions) m
      where btrim(m->>'employee_code') = p.employee_code
    )
    and not exists (
      select 1
      from public.salary_payouts sp
      join public.salary_payout_lines l on l.payout_id = sp.id
      where sp.payroll_period_id = p_period_id
        and sp.status <> 'cancelled'
        and l.employee_code = p.employee_code
    )
    and not exists (
      select 1
      from public.salary_payouts sp
      join public.salary_payout_exclusions e on e.payout_id = sp.id
      where sp.payroll_period_id = p_period_id
        and sp.status <> 'cancelled'
        and e.employee_code = p.employee_code
    )
  order by p.employee_code;

  -- Snapshot each exclusion with the employee name/net_pay from the payslip.
  insert into public.salary_payout_exclusions (
    payout_id, employee_code, employee_name, net_pay, reason, created_by
  )
  select
    v_payout_id, p.employee_code, p.employee_name, p.net_pay, btrim(m->>'reason'), v_actor
  from jsonb_array_elements(v_exclusions) m
  join public.payroll_bn_payslips p
    on p.period_id = p_period_id
   and p.net_pay > 0
   and p.group_name = any(v_groups)
   and p.employee_code = btrim(m->>'employee_code')
  order by p.employee_code;

  insert into public.finance_zalo_notifications (
    event_type, entity_id, group_key, message_body, status
  ) values (
    'salary_payout_created',
    v_payout_id,
    'finance',
    coalesce(
      public.build_finance_zalo_salary_payout_message(v_payout_id, 'salary_payout_created'),
      'Chi lương (' ||
        case when v_scope = 'tan_tao' then 'Bếp Tân Tạo' else 'Bếp Q7' end ||
        '): ' || v_payout_number
    ),
    'pending'
  )
  on conflict (event_type, entity_id) do nothing;

  v_result := jsonb_build_object(
    'payout_id', v_payout_id,
    'payout_number', v_payout_number,
    'period_name', v_period.period_name,
    'scope', v_scope,
    'employee_count', v_employee_count,
    'total_amount', v_total,
    'status', 'pending',
    'replayed', false
  );

  insert into public.salary_payout_idempotency (
    idempotency_key, payout_id, result, created_by
  ) values (
    v_key, v_payout_id, v_result, v_actor
  )
  on conflict (idempotency_key) do nothing;

  return v_result;
end;
$$;

revoke all on function public.create_salary_payout(uuid, text, jsonb, text) from public, anon;
grant execute on function public.create_salary_payout(uuid, text, jsonb, text) to authenticated, service_role;

comment on function public.create_salary_payout(uuid, text, jsonb, text) is
  'Owner / salary_cash edit (or service_role): snapshot one published payroll_bn period and scope (default q7) into a pending cash-salary payout. Every payslip read is limited to the scope groups; employees already paid or previously excluded in another live payout of the period are skipped (never raised); one live payout per (period, scope); idempotent by key.';

-- ---------------------------------------------------------------------------
-- 7. get_salary_payout — return the stored scope so the UI can label Q7 and
--    Tân Tạo payouts apart (source stays payroll_q7 for both scopes).
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_payout(p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sp public.salary_payouts%rowtype;
  v_lines jsonb := '[]'::jsonb;
  v_receipts jsonb := '[]'::jsonb;
  v_attachments jsonb := '[]'::jsonb;
  v_exclusions jsonb := '[]'::jsonb;
  v_ceo_evidence jsonb := '[]'::jsonb;
begin
  if not (
    (
      v_uid is not null
      and (
        public.has_role(v_uid, 'owner')
        or public.has_module_permission(v_uid, 'salary_cash', 'view')
      )
    )
    or public.material_master_jwt_role() = 'service_role'
  ) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  select * into v_sp from public.salary_payouts where id = p_id;
  if not found then
    return null;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', l.id,
    'payout_id', l.payout_id,
    'employee_code', l.employee_code,
    'employee_name', l.employee_name,
    'net_pay', l.net_pay,
    'note', l.note,
    'receipt_storage_path', l.receipt_storage_path,
    'receipt_sha256', l.receipt_sha256,
    'receipt_amount', l.receipt_amount,
    'receipt_beneficiary', l.receipt_beneficiary,
    'receipt_reference', l.receipt_reference,
    'matched_at', l.matched_at,
    'matched_by', l.matched_by
  ) order by l.employee_code), '[]'::jsonb)
  into v_lines
  from public.salary_payout_lines l
  where l.payout_id = p_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'payout_id', r.payout_id,
    'storage_path', r.storage_path,
    'file_sha256', r.file_sha256,
    'ocr_amount', r.ocr_amount,
    'ocr_beneficiary', r.ocr_beneficiary,
    'ocr_reference', r.ocr_reference,
    'ocr_error', r.ocr_error,
    'status', r.status,
    'uploaded_by', r.uploaded_by,
    'created_at', r.created_at
  ) order by r.created_at), '[]'::jsonb)
  into v_receipts
  from public.salary_payout_receipts r
  where r.payout_id = p_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'payout_id', a.payout_id,
    'storage_path', a.storage_path,
    'file_name', a.file_name,
    'mime_type', a.mime_type,
    'size_bytes', a.size_bytes,
    'file_sha256', a.file_sha256,
    'uploaded_by', a.uploaded_by,
    'created_at', a.created_at
  ) order by a.created_at), '[]'::jsonb)
  into v_attachments
  from public.salary_payout_attachments a
  where a.payout_id = p_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id,
    'employee_code', e.employee_code,
    'employee_name', e.employee_name,
    'net_pay', e.net_pay,
    'reason', e.reason,
    'created_by', e.created_by,
    'created_at', e.created_at
  ) order by e.employee_code), '[]'::jsonb)
  into v_exclusions
  from public.salary_payout_exclusions e
  where e.payout_id = p_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'storage_path', e.storage_path,
    'file_sha256', e.file_sha256,
    'ocr_amount', e.ocr_amount
  ) order by e.position, e.created_at), '[]'::jsonb)
  into v_ceo_evidence
  from public.salary_payout_ceo_evidence e
  where e.payout_id = p_id;

  -- Legacy payouts have no evidence rows yet: expose the old single slip.
  if v_ceo_evidence = '[]'::jsonb and v_sp.ceo_evidence_storage_path is not null then
    v_ceo_evidence := jsonb_build_array(jsonb_build_object(
      'storage_path', v_sp.ceo_evidence_storage_path,
      'file_sha256', v_sp.ceo_evidence_sha256,
      'ocr_amount', null
    ));
  end if;

  return jsonb_build_object(
    'payout', jsonb_build_object(
      'id', v_sp.id,
      'payout_number', v_sp.payout_number,
      'payroll_period_id', v_sp.payroll_period_id,
      'source', v_sp.source,
      'scope', v_sp.scope,
      'period_name', v_sp.period_name,
      'employee_count', v_sp.employee_count,
      'total_amount', v_sp.total_amount,
      'status', v_sp.status,
      'pay_method', v_sp.pay_method,
      'ceo_evidence_storage_path', v_sp.ceo_evidence_storage_path,
      'ceo_evidence_sha256', v_sp.ceo_evidence_sha256,
      'ceo_evidence', coalesce(v_ceo_evidence, '[]'::jsonb),
      'ceo_paid_at', v_sp.ceo_paid_at,
      'ceo_paid_by', v_sp.ceo_paid_by,
      'completed_at', v_sp.completed_at,
      'completed_by', v_sp.completed_by,
      'created_by', v_sp.created_by,
      'created_at', v_sp.created_at,
      'note', v_sp.note
    ),
    'lines', coalesce(v_lines, '[]'::jsonb),
    'receipts', coalesce(v_receipts, '[]'::jsonb),
    'attachments', coalesce(v_attachments, '[]'::jsonb),
    'exclusions', coalesce(v_exclusions, '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_salary_payout(uuid) from public, anon;
grant execute on function public.get_salary_payout(uuid) to authenticated, service_role;

comment on function public.get_salary_payout(uuid) is
  'Owner / salary_cash view (or service_role): salary payout header (incl. source, scope, pay_method and the ordered ceo_evidence array, falling back to the legacy single slip), employee lines (incl. note), uploaded receipts, supporting attachments and the excluded employees (with reasons) ordered by employee_code/created_at.';
