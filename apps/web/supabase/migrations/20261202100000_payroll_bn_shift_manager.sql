-- ============================================================================
-- Migration: Bếp phó quản lý ca + ngày nghỉ cố định + trễ (payroll_bn)
--
-- This migration is a NEW additive layer on top of the applied shift
-- migrations (20261110180000_payroll_bn_shift_schedule.sql and
-- 20261110200000_payroll_bn_shift_requests.sql, both already applied and never
-- edited here):
--   * payroll_bn_shift_types.group_names — a shift may be limited to groups
--     (NULL = every eligible group).
--   * payroll_bn_shift_managers — data-driven shift manager(s). Seeded with
--     00025 (Lưu Vĩnh An) for 'Bếp bánh' and 'Kho BN'.
--   * payroll_bn_employee_day_off — one fixed weekly day off per employee,
--     approved by a shift manager.
--   * Coverage / warnings count inside each employee group, never across all
--     eligible employees.
--   * Employee RPCs stay service_role only (called by payslip-shifts after the
--     psp_ session + device check). Manager RPCs are also service_role only and
--     re-check payroll_bn_shift_manager_groups inside, because the Edge
--     Function supplies the manager code from the verified psp_ session.
--   * A manager can never edit late minutes, attendance events/rows or payroll
--     data, cannot edit any past cell, today's cell of a published week or a
--     closed date, and cannot publish a week covering groups they do not own.
--
-- No cron, no notification, no paid API, no Zalo send. Everything is data.
-- This migration has NOT been applied to production.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Per-group shift types
-- ---------------------------------------------------------------------------
alter table public.payroll_bn_shift_types
  add column if not exists group_names text[];

comment on column public.payroll_bn_shift_types.group_names is
  'Employee groups this shift is available to. NULL = every eligible group.';

insert into public.payroll_bn_shift_types(
  code,
  label,
  start_time,
  sort,
  active,
  group_names
) values
  ('ca-0800', 'Ca 08:00', time '08:00', 4, true, array['Bếp bánh']::text[]),
  ('ca-0900', 'Ca 09:00', time '09:00', 5, true, null)
on conflict (code) do update
set label = excluded.label,
    start_time = excluded.start_time,
    sort = excluded.sort,
    active = true,
    group_names = excluded.group_names;

-- The early kitchen shifts stay Bếp bánh only; 09:00 is shared by both groups.
update public.payroll_bn_shift_types
set group_names = array['Bếp bánh']::text[]
where code in ('ca-0500', 'ca-0600', 'ca-0700', 'ca-0800');

update public.payroll_bn_shift_types
set group_names = null
where code = 'ca-0900';

-- ca-0430 intentionally stays inactive (and is not touched).

-- Add Kho BN to the eligible groups without dropping any existing group.
update public.payroll_bn_shift_settings
set eligible_groups = (
  select array_agg(distinct value order by value)
  from unnest(coalesce(eligible_groups, '{}'::text[]) || array['Kho BN']::text[]) as value
)
where id
  and not ('Kho BN' = any (coalesce(eligible_groups, '{}'::text[])));

-- Marks only the cells an approved fixed day off created from an empty cell,
-- so revoking that approval can remove exactly those cells and leave any
-- manager-set off day untouched.
alter table public.payroll_bn_shift_entries
  add column if not exists day_off_created boolean not null default false;

comment on column public.payroll_bn_shift_entries.day_off_created is
  'True only for cells inserted by an approved fixed day off; cleared by manager edits.';

-- Marks existing employee/carried cells that an approved fixed day off turned
-- into off (their old shift sits in previous_shift_code). Revoking restores
-- only these; any manager edit clears the marker.
alter table public.payroll_bn_shift_entries
  add column if not exists day_off_touched boolean not null default false;

comment on column public.payroll_bn_shift_entries.day_off_touched is
  'True only for existing cells turned off by an approved fixed day off; cleared by manager edits.';

-- ---------------------------------------------------------------------------
-- 2) Shift managers (data-driven; no hard-coded role in code)
-- ---------------------------------------------------------------------------
create table if not exists public.payroll_bn_shift_managers (
  employee_code text primary key check (length(btrim(employee_code)) > 0),
  group_names text[] not null check (cardinality(group_names) > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists set_updated_at_payroll_bn_shift_managers
  on public.payroll_bn_shift_managers;
create trigger set_updated_at_payroll_bn_shift_managers
before update on public.payroll_bn_shift_managers
for each row execute function public.handle_updated_at();

alter table public.payroll_bn_shift_managers enable row level security;

drop policy if exists payroll_bn_shift_managers_select
  on public.payroll_bn_shift_managers;
create policy payroll_bn_shift_managers_select on public.payroll_bn_shift_managers
  for select to authenticated
  using (
    public.has_role((select auth.uid()), 'owner')
    or public.has_module_permission((select auth.uid()), 'payroll', 'edit')
  );

drop policy if exists payroll_bn_shift_managers_insert
  on public.payroll_bn_shift_managers;
create policy payroll_bn_shift_managers_insert on public.payroll_bn_shift_managers
  for insert to authenticated
  with check (
    public.has_role((select auth.uid()), 'owner')
    or public.has_module_permission((select auth.uid()), 'payroll', 'edit')
  );

drop policy if exists payroll_bn_shift_managers_update
  on public.payroll_bn_shift_managers;
create policy payroll_bn_shift_managers_update on public.payroll_bn_shift_managers
  for update to authenticated
  using (
    public.has_role((select auth.uid()), 'owner')
    or public.has_module_permission((select auth.uid()), 'payroll', 'edit')
  )
  with check (
    public.has_role((select auth.uid()), 'owner')
    or public.has_module_permission((select auth.uid()), 'payroll', 'edit')
  );

drop policy if exists payroll_bn_shift_managers_delete
  on public.payroll_bn_shift_managers;
create policy payroll_bn_shift_managers_delete on public.payroll_bn_shift_managers
  for delete to authenticated
  using (
    public.has_role((select auth.uid()), 'owner')
    or public.has_module_permission((select auth.uid()), 'payroll', 'edit')
  );

revoke all on table public.payroll_bn_shift_managers from public, anon, authenticated;
grant select, insert, update, delete on table public.payroll_bn_shift_managers
  to authenticated;
grant all on table public.payroll_bn_shift_managers to service_role;

-- Bếp phó An — 'Bếp bánh' + 'Kho BN'. Data only: an owner can add/remove more.
insert into public.payroll_bn_shift_managers(employee_code, group_names, active)
values ('00025', '{Bếp bánh,Kho BN}'::text[], true)
on conflict (employee_code) do update
set group_names = excluded.group_names,
    active = true;

create or replace function public.payroll_bn_shift_manager_groups(p_code text)
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select m.group_names
    from public.payroll_bn_shift_managers m
    where m.employee_code = btrim(coalesce(p_code, ''))
      and m.active
  ), '{}'::text[]);
$$;

-- ---------------------------------------------------------------------------
-- 3) One fixed weekly day off per employee
-- ---------------------------------------------------------------------------
create table if not exists public.payroll_bn_employee_day_off (
  employee_code text primary key check (length(btrim(employee_code)) > 0),
  iso_dow integer not null check (iso_dow between 1 and 7),
  state text not null default 'pending'
    check (state in ('pending', 'approved', 'rejected')),
  submitted_at timestamptz not null default now(),
  decided_by_code text,
  decided_at timestamptz,
  decision_note text check (decision_note is null or length(decision_note) <= 500)
);

comment on table public.payroll_bn_employee_day_off is
  'One fixed ISO weekday off per employee. Pending/approved choices count against the group max; rejected lets the employee choose again.';

alter table public.payroll_bn_employee_day_off enable row level security;
revoke all on table public.payroll_bn_employee_day_off from public, anon, authenticated;
grant all on table public.payroll_bn_employee_day_off to service_role;

-- Reuse the append-only audit trigger pattern and add the day-off branch.
create or replace function public.audit_payroll_bn_shift_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row jsonb;
  v_action text;
begin
  v_row := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;

  if tg_table_name = 'payroll_bn_shift_entries' then
    v_action := 'entry_' || lower(tg_op);
    insert into public.payroll_bn_shift_events(
      week_start,
      employee_code,
      work_date,
      action,
      actor_id,
      payload
    ) values (
      (v_row->>'week_start')::date,
      v_row->>'employee_code',
      (v_row->>'work_date')::date,
      v_action,
      auth.uid(),
      jsonb_build_object(
        'before', case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end,
        'after', case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end
      )
    );
  elsif tg_table_name = 'payroll_bn_employee_day_off' then
    v_action := 'day_off_' || lower(tg_op);
    insert into public.payroll_bn_shift_events(
      week_start,
      employee_code,
      work_date,
      action,
      actor_id,
      payload
    ) values (
      null,
      v_row->>'employee_code',
      null,
      v_action,
      auth.uid(),
      jsonb_build_object(
        'before', case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end,
        'after', case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end
      )
    );
  else
    v_action := 'week_' || lower(tg_op);
    insert into public.payroll_bn_shift_events(
      week_start,
      employee_code,
      work_date,
      action,
      actor_id,
      payload
    ) values (
      (v_row->>'week_start')::date,
      null,
      null,
      v_action,
      auth.uid(),
      jsonb_build_object(
        'before', case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end,
        'after', case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end
      )
    );
  end if;

  return coalesce(new, old);
end;
$$;

drop trigger if exists audit_payroll_bn_employee_day_off_changes
  on public.payroll_bn_employee_day_off;
create trigger audit_payroll_bn_employee_day_off_changes
after insert or update or delete on public.payroll_bn_employee_day_off
for each row execute function public.audit_payroll_bn_shift_change();

-- ---------------------------------------------------------------------------
-- 4) Shared helpers
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_shift_employee_group(p_employee_code text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  with latest_period as (
    select p.id
    from public.payroll_bn_periods p
    order by p.date_from desc, p.created_at desc
    limit 1
  )
  select e.group_name
  from latest_period lp
  join public.payroll_bn_period_employees e on e.period_id = lp.id
  where e.employee_code = btrim(coalesce(p_employee_code, ''))
  limit 1;
$$;

/**
 * A shift code is valid for one employee group when it is active and either
 * has no group restriction or lists that group. NULL/blank group only matches
 * unrestricted shifts.
 */
create or replace function public.payroll_bn_shift_code_allowed(
  p_shift_code text,
  p_group_name text
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.payroll_bn_shift_types t
    where t.code = btrim(coalesce(p_shift_code, ''))
      and t.active
      and (
        t.group_names is null
        or (
          nullif(btrim(coalesce(p_group_name, '')), '') is not null
          and btrim(p_group_name) = any (t.group_names)
        )
      )
  );
$$;

-- ---------------------------------------------------------------------------
-- 5) Coverage counts inside each employee group (never across groups)
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_shift_coverage(p_week_start date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_settings public.payroll_bn_shift_settings%rowtype;
  v_date date;
  v_iso integer;
  v_day_offset integer;
  v_dates jsonb := '[]'::jsonb;
  v_shifts jsonb;
  v_groups jsonb;
  v_group record;
  v_type record;
  v_needed integer;
  v_group_name text;
  v_registered integer;
  v_group_registered integer;
  v_group_needed integer;
  v_off_count integer;
  v_total_staff integer;
  -- employee_code -> latest-period group, resolved once per call.
  v_group_map jsonb := '{}'::jsonb;
begin
  select * into v_settings
  from public.payroll_bn_shift_settings
  where id;

  select coalesce(jsonb_object_agg(e.employee_code, e.group_name), '{}'::jsonb)
  into v_group_map
  from (
    select p.id
    from public.payroll_bn_periods p
    order by p.date_from desc, p.created_at desc
    limit 1
  ) lp
  join public.payroll_bn_period_employees e on e.period_id = lp.id;

  if p_week_start is null then
    return jsonb_build_object('week_start', null, 'dates', '[]'::jsonb);
  end if;

  for v_day_offset in 0..6 loop
    v_date := p_week_start + v_day_offset;
    v_iso := extract(isodow from v_date)::integer;

    for v_group in
      select distinct btrim(g.value) as group_name
      from unnest(coalesce(v_settings.eligible_groups, '{}'::text[])) as g(value)
      where btrim(g.value) <> ''
      order by 1
    loop
      v_shifts := '[]'::jsonb;
      v_groups := '[]'::jsonb;

      for v_type in
        select t.code
        from public.payroll_bn_shift_types t
        where t.active
          and (
            t.group_names is null
            or v_group.group_name = any (t.group_names)
          )
        order by t.sort, t.code
      loop
        v_needed := 0;
        v_group_name := null;

        select q.needed, q.quota_group
        into v_needed, v_group_name
        from public.payroll_bn_shift_quotas q
        where q.shift_code = v_type.code
          and (q.iso_dow = v_iso or q.iso_dow is null)
        order by q.iso_dow nulls last
        limit 1;

        v_needed := coalesce(v_needed, 0);

        select count(*)
        into v_registered
        from public.payroll_bn_shift_entries en
        where en.week_start = p_week_start
          and en.work_date = v_date
          and en.shift_code = v_type.code
          and en.state = 'registered'
          and (v_group_map->>en.employee_code) = v_group.group_name;

        -- Shifts that share a quota group are full / short together: the
        -- group's registered total is compared with the group's needed number.
        v_group_registered := v_registered;
        v_group_needed := v_needed;
        if v_group_name is not null then
          select coalesce(max(q.needed), 0)
          into v_group_needed
          from public.payroll_bn_shift_quotas q
          join public.payroll_bn_shift_types t on t.code = q.shift_code and t.active
          where q.quota_group = v_group_name
            and (q.iso_dow = v_iso or q.iso_dow is null);

          select count(*)
          into v_group_registered
          from public.payroll_bn_shift_entries en
          where en.week_start = p_week_start
            and en.work_date = v_date
            and en.state = 'registered'
            and (v_group_map->>en.employee_code) = v_group.group_name
            and en.shift_code in (
              select q.shift_code
              from public.payroll_bn_shift_quotas q
              where q.quota_group = v_group_name
                and (q.iso_dow = v_iso or q.iso_dow is null)
            );
        end if;

        v_shifts := v_shifts || jsonb_build_array(jsonb_build_object(
          'group_name', v_group.group_name,
          'code', v_type.code,
          'shift_code', v_type.code,
          'registered', v_registered,
          'needed', v_needed,
          'quota_group', v_group_name,
          'full', v_group_registered >= v_group_needed,
          'need_more', v_group_needed > v_group_registered
        ));
      end loop;

      for v_group_name in
        select distinct q.quota_group
        from public.payroll_bn_shift_quotas q
        join public.payroll_bn_shift_types t on t.code = q.shift_code
        where t.active
          and q.quota_group is not null
          and (q.iso_dow = v_iso or q.iso_dow is null)
          and (t.group_names is null or v_group.group_name = any (t.group_names))
        order by q.quota_group
      loop
        select coalesce(max(q.needed), 0)
        into v_needed
        from public.payroll_bn_shift_quotas q
        join public.payroll_bn_shift_types t on t.code = q.shift_code
        where t.active
          and q.quota_group = v_group_name
          and (q.iso_dow = v_iso or q.iso_dow is null);

        select count(distinct en.employee_code)
        into v_registered
        from public.payroll_bn_shift_entries en
        join public.payroll_bn_shift_quotas q on q.shift_code = en.shift_code
        join public.payroll_bn_shift_types t on t.code = q.shift_code
        where en.week_start = p_week_start
          and en.work_date = v_date
          and en.state = 'registered'
          and en.shift_code is not null
          and t.active
          and q.quota_group = v_group_name
          and (q.iso_dow = v_iso or q.iso_dow is null)
          and (v_group_map->>en.employee_code) = v_group.group_name;

        v_groups := v_groups || jsonb_build_array(jsonb_build_object(
          'group_name', v_group.group_name,
          'quota_group', v_group_name,
          'registered', v_registered,
          'needed', v_needed,
          'full', v_registered >= v_needed
        ));
      end loop;

      select
        count(*) filter (where en.shift_code is null),
        count(*) filter (where en.shift_code is not null)
      into v_off_count, v_total_staff
      from public.payroll_bn_shift_entries en
      where en.week_start = p_week_start
        and en.work_date = v_date
        and en.state = 'registered'
        and (v_group_map->>en.employee_code) = v_group.group_name;

      v_dates := v_dates || jsonb_build_array(jsonb_build_object(
        'work_date', v_date,
        'group_name', v_group.group_name,
        'shifts', v_shifts,
        'quota_groups', v_groups,
        'off_count', coalesce(v_off_count, 0),
        'total_staff', coalesce(v_total_staff, 0)
      ));
    end loop;
  end loop;

  return jsonb_build_object(
    'week_start', p_week_start,
    'dates', v_dates,
    'settings', jsonb_build_object(
      'max_off_per_day', coalesce(v_settings.max_off_per_day, 2),
      'min_staff_per_day', coalesce(v_settings.min_staff_per_day, 5)
    )
  );
end;
$$;

-- Warnings already receive one per-group date row, so their counts are per
-- group; group_name is added for callers that want to display it.
create or replace function public.payroll_bn_shift_date_warnings(p_day jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_settings public.payroll_bn_shift_settings%rowtype;
  v_below_needed jsonb;
  v_below_groups jsonb;
  v_over_needed jsonb;
  v_over_groups jsonb;
  v_total integer := 0;
  v_off integer := 0;
  v_min_staff integer;
  v_max_off integer;
begin
  select * into v_settings
  from public.payroll_bn_shift_settings
  where id;

  v_min_staff := coalesce(v_settings.min_staff_per_day, 5);
  v_max_off := coalesce(v_settings.max_off_per_day, 2);

  if p_day is null then
    return jsonb_build_object(
      'group_name', null,
      'below_needed', '[]'::jsonb,
      'below_quota_group', '[]'::jsonb,
      'over_needed', '[]'::jsonb,
      'over_quota_group', '[]'::jsonb,
      'below_min_staff', false,
      'off_above_max', false,
      'min_staff_per_day', v_min_staff,
      'max_off_per_day', v_max_off,
      'has_warning', false
    );
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'code', s.value->>'code',
        'shift_code', coalesce(s.value->>'shift_code', s.value->>'code'),
        'registered', (s.value->>'registered')::integer,
        'needed', (s.value->>'needed')::integer
      )
      order by s.value->>'code'
    ),
    '[]'::jsonb
  )
  into v_below_needed
  from jsonb_array_elements(coalesce(p_day->'shifts', '[]'::jsonb)) s
  where coalesce((s.value->>'need_more')::boolean, false)
    and nullif(s.value->>'quota_group', '') is null;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'quota_group', g.value->>'quota_group',
        'registered', (g.value->>'registered')::integer,
        'needed', (g.value->>'needed')::integer
      )
      order by g.value->>'quota_group'
    ),
    '[]'::jsonb
  )
  into v_below_groups
  from jsonb_array_elements(coalesce(p_day->'quota_groups', '[]'::jsonb)) g
  where (g.value->>'needed')::integer > (g.value->>'registered')::integer;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'code', s.value->>'code',
        'shift_code', coalesce(s.value->>'shift_code', s.value->>'code'),
        'registered', (s.value->>'registered')::integer,
        'needed', (s.value->>'needed')::integer
      )
      order by s.value->>'code'
    ),
    '[]'::jsonb
  )
  into v_over_needed
  from jsonb_array_elements(coalesce(p_day->'shifts', '[]'::jsonb)) s
  where (s.value->>'registered')::integer > (s.value->>'needed')::integer
    and nullif(s.value->>'quota_group', '') is null;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'quota_group', g.value->>'quota_group',
        'registered', (g.value->>'registered')::integer,
        'needed', (g.value->>'needed')::integer
      )
      order by g.value->>'quota_group'
    ),
    '[]'::jsonb
  )
  into v_over_groups
  from jsonb_array_elements(coalesce(p_day->'quota_groups', '[]'::jsonb)) g
  where (g.value->>'registered')::integer > (g.value->>'needed')::integer;

  v_total := coalesce((p_day->>'total_staff')::integer, 0);
  v_off := coalesce((p_day->>'off_count')::integer, 0);

  return jsonb_build_object(
    'group_name', p_day->>'group_name',
    'below_needed', v_below_needed,
    'below_quota_group', v_below_groups,
    'over_needed', v_over_needed,
    'over_quota_group', v_over_groups,
    'below_min_staff', v_total < v_min_staff,
    'off_above_max', v_off > v_max_off,
    'min_staff_per_day', v_min_staff,
    'max_off_per_day', v_max_off,
    'has_warning',
      jsonb_array_length(v_below_needed) > 0
      or jsonb_array_length(v_below_groups) > 0
      or jsonb_array_length(v_over_needed) > 0
      or jsonb_array_length(v_over_groups) > 0
      or v_total < v_min_staff
      or v_off > v_max_off
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 6) Employee registration (service_role only)
-- ---------------------------------------------------------------------------
create or replace function public.submit_payroll_bn_shift_registration(
  p_employee_code text,
  p_week_start date,
  p_entries jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_week date;
  v_settings public.payroll_bn_shift_settings%rowtype;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_status text;
  v_closed_dates date[];
  v_group text;
  v_elem jsonb;
  v_date date;
  v_shift text;
  v_seen date[] := '{}'::date[];
  v_valid jsonb := '[]'::jsonb;
  v_result jsonb := '[]'::jsonb;
  v_expected integer := 0;
  v_off_days integer := 0;
  v_count integer;
  v_needed integer;
  v_quota_group text;
  v_state text;
  v_iso integer;
  v_group_map jsonb := '{}'::jsonb;
begin
  if v_employee = '' or p_week_start is null then
    raise exception 'shift_employee_required' using errcode = '22023';
  end if;

  v_week := public.payroll_bn_shift_week_start(p_week_start);

  perform pg_advisory_xact_lock(
    hashtextextended('payroll_bn_shift_week:' || v_week::text, 0)
  );

  if not public.payroll_bn_shift_eligible(v_employee, v_week) then
    raise exception 'shift_not_eligible' using errcode = '22023';
  end if;

  v_group := public.payroll_bn_shift_employee_group(v_employee);

  select * into v_settings
  from public.payroll_bn_shift_settings
  where id;

  select coalesce(jsonb_object_agg(e.employee_code, e.group_name), '{}'::jsonb)
  into v_group_map
  from (
    select p.id
    from public.payroll_bn_periods p
    order by p.date_from desc, p.created_at desc
    limit 1
  ) lp
  join public.payroll_bn_period_employees e on e.period_id = lp.id;

  select * into v_week_row
  from public.payroll_bn_shift_weeks
  where week_start = v_week
  for update;

  v_status := coalesce(v_week_row.status, 'open');
  v_closed_dates := coalesce(v_week_row.closed_dates, '{}'::date[]);

  if v_status <> 'open'
     or now() < public.payroll_bn_shift_opens_at(v_week)
     or now() > public.payroll_bn_shift_deadline(v_week) then
    raise exception 'shift_registration_closed' using errcode = '22023';
  end if;

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    raise exception 'shift_incomplete_week' using errcode = '22023';
  end if;

  for v_elem in select value from jsonb_array_elements(p_entries) loop
    if jsonb_typeof(v_elem) <> 'object' then
      raise exception 'shift_incomplete_week' using errcode = '22023';
    end if;

    begin
      v_date := (v_elem->>'work_date')::date;
    exception when others then
      raise exception 'shift_incomplete_week' using errcode = '22023';
    end;

    if v_date is null or v_date < v_week or v_date > v_week + 6 then
      raise exception 'shift_incomplete_week' using errcode = '22023';
    end if;

    if v_date = any(v_closed_dates) then
      continue;
    end if;

    if v_date = any(v_seen) then
      raise exception 'shift_incomplete_week' using errcode = '22023';
    end if;
    v_seen := array_append(v_seen, v_date);

    v_shift := nullif(btrim(coalesce(v_elem->>'shift_code', '')), '');
    if v_shift is null then
      v_off_days := v_off_days + 1;
    elsif not public.payroll_bn_shift_code_allowed(v_shift, v_group) then
      raise exception 'shift_invalid_shift' using errcode = '22023';
    end if;

    v_valid := v_valid || jsonb_build_array(jsonb_build_object(
      'work_date', v_date,
      'shift_code', v_shift
    ));
  end loop;

  select count(*)
  into v_expected
  from generate_series(0, 6) as day_offset
  where (v_week + day_offset) <> all (v_closed_dates);

  if coalesce(array_length(v_seen, 1), 0) <> v_expected then
    raise exception 'shift_incomplete_week' using errcode = '22023';
  end if;

  if v_off_days < coalesce(v_settings.min_off_days_per_week, 1) then
    raise exception 'shift_day_off_required' using errcode = '22023';
  end if;

  -- Resolve waitlist state against other employees in the SAME group only:
  -- this employee's own previous rows are about to be replaced.
  for v_elem in select value from jsonb_array_elements(v_valid) loop
    v_date := (v_elem->>'work_date')::date;
    v_shift := nullif(btrim(coalesce(v_elem->>'shift_code', '')), '');
    v_iso := extract(isodow from v_date)::integer;

    if v_shift is null then
      select count(*)
      into v_count
      from public.payroll_bn_shift_entries en
      where en.week_start = v_week
        and en.work_date = v_date
        and en.state = 'registered'
        and en.shift_code is null
        and en.employee_code <> v_employee
        and (v_group_map->>en.employee_code) = v_group;

      v_state := case
        when v_count >= coalesce(v_settings.max_off_per_day, 2) then 'waitlist'
        else 'registered'
      end;
    else
      v_needed := null;
      v_quota_group := null;

      select q.needed, q.quota_group
      into v_needed, v_quota_group
      from public.payroll_bn_shift_quotas q
      join public.payroll_bn_shift_types t on t.code = q.shift_code
      where q.shift_code = v_shift
        and t.active
        and (q.iso_dow = v_iso or q.iso_dow is null)
      order by q.iso_dow nulls last
      limit 1;

      if v_needed is null then
        v_state := 'waitlist';
      elsif v_quota_group is null then
        select count(*)
        into v_count
        from public.payroll_bn_shift_entries en
        where en.week_start = v_week
          and en.work_date = v_date
          and en.state = 'registered'
          and en.shift_code = v_shift
          and en.employee_code <> v_employee
          and (v_group_map->>en.employee_code) = v_group;

        v_state := case when v_count >= v_needed then 'waitlist' else 'registered' end;
      else
        select count(distinct en.employee_code)
        into v_count
        from public.payroll_bn_shift_entries en
        join public.payroll_bn_shift_quotas q on q.shift_code = en.shift_code
        join public.payroll_bn_shift_types t on t.code = q.shift_code
        where en.week_start = v_week
          and en.work_date = v_date
          and en.state = 'registered'
          and en.shift_code is not null
          and en.employee_code <> v_employee
          and t.active
          and q.quota_group = v_quota_group
          and (q.iso_dow = v_iso or q.iso_dow is null)
          and (v_group_map->>en.employee_code) = v_group;

        select coalesce(max(q.needed), 0)
        into v_needed
        from public.payroll_bn_shift_quotas q
        join public.payroll_bn_shift_types t on t.code = q.shift_code
        where t.active
          and q.quota_group = v_quota_group
          and (q.iso_dow = v_iso or q.iso_dow is null);

        v_state := case when v_count >= v_needed then 'waitlist' else 'registered' end;
      end if;
    end if;

    v_result := v_result || jsonb_build_array(jsonb_build_object(
      'work_date', v_date,
      'shift_code', v_shift,
      'state', v_state
    ));
  end loop;

  insert into public.payroll_bn_shift_weeks(week_start, status)
  values (v_week, 'open')
  on conflict (week_start) do nothing;

  delete from public.payroll_bn_shift_entries
  where employee_code = v_employee
    and week_start = v_week;

  for v_elem in select value from jsonb_array_elements(v_result) loop
    insert into public.payroll_bn_shift_entries(
      week_start,
      employee_code,
      work_date,
      shift_code,
      state,
      source,
      previous_shift_code,
      updated_by
    ) values (
      v_week,
      v_employee,
      (v_elem->>'work_date')::date,
      nullif(btrim(coalesce(v_elem->>'shift_code', '')), ''),
      v_elem->>'state',
      'employee',
      null,
      v_uid
    );
  end loop;

  return public.get_payroll_bn_shift_week(v_employee, v_week);
end;
$$;

-- ---------------------------------------------------------------------------
-- 7) Employee change/leave request (service_role only)
-- ---------------------------------------------------------------------------
create or replace function public.submit_payroll_bn_shift_request(
  p_employee_code text,
  p_work_date date,
  p_kind text,
  p_to_shift_code text,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_kind text := lower(btrim(coalesce(p_kind, '')));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_to text := nullif(btrim(coalesce(p_to_shift_code, '')), '');
  v_group text;
  v_week date;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_status text;
  v_deadline timestamptz;
  v_entry public.payroll_bn_shift_entries%rowtype;
  v_request public.payroll_bn_shift_requests%rowtype;
  v_cov jsonb;
  v_day jsonb;
begin
  if v_employee = '' then
    raise exception 'shift_employee_required' using errcode = '22023';
  end if;
  if p_work_date is null then
    raise exception 'shift_request_work_date_required' using errcode = '22023';
  end if;
  if v_kind not in ('change', 'leave') then
    raise exception 'shift_request_invalid_kind' using errcode = '22023';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 500 then
    raise exception 'shift_request_reason_required' using errcode = '22023';
  end if;

  v_week := public.payroll_bn_shift_week_start(p_work_date);
  if v_week is null then
    raise exception 'shift_request_work_date_required' using errcode = '22023';
  end if;

  if not public.payroll_bn_shift_eligible(v_employee, v_week) then
    raise exception 'shift_not_eligible' using errcode = '22023';
  end if;

  v_group := public.payroll_bn_shift_employee_group(v_employee);

  select * into v_week_row
  from public.payroll_bn_shift_weeks
  where week_start = v_week;

  v_status := coalesce(v_week_row.status, 'open');
  v_deadline := public.payroll_bn_shift_deadline(v_week);

  if v_status <> 'published' and (v_deadline is null or now() <= v_deadline) then
    raise exception 'shift_request_use_registration' using errcode = '22023';
  end if;

  if p_work_date < (now() at time zone 'Asia/Ho_Chi_Minh')::date then
    raise exception 'shift_request_past_date' using errcode = '22023';
  end if;

  if p_work_date = any (coalesce(v_week_row.closed_dates, '{}'::date[])) then
    raise exception 'shift_request_closed_date' using errcode = '22023';
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = v_employee
    and work_date = p_work_date;

  if v_kind = 'leave' then
    if v_entry.id is null
       or v_entry.shift_code is null
       or v_entry.state <> 'registered' then
      raise exception 'shift_request_no_shift' using errcode = '22023';
    end if;
    v_to := null;
  else
    if v_to is null or not public.payroll_bn_shift_code_allowed(v_to, v_group) then
      raise exception 'shift_invalid_shift' using errcode = '22023';
    end if;
    if v_to is not distinct from v_entry.shift_code then
      raise exception 'shift_request_same_shift' using errcode = '22023';
    end if;
  end if;

  if exists (
    select 1
    from public.payroll_bn_shift_requests r
    where r.employee_code = v_employee
      and r.work_date = p_work_date
      and r.state = 'pending'
  ) then
    raise exception 'shift_request_duplicate' using errcode = '22023';
  end if;

  insert into public.payroll_bn_shift_weeks(week_start, status)
  values (v_week, 'open')
  on conflict (week_start) do nothing;

  begin
    insert into public.payroll_bn_shift_requests(
      week_start,
      work_date,
      employee_code,
      kind,
      from_shift_code,
      to_shift_code,
      reason,
      state
    ) values (
      v_week,
      p_work_date,
      v_employee,
      v_kind,
      v_entry.shift_code,
      v_to,
      v_reason,
      'pending'
    )
    returning * into v_request;
  exception when unique_violation then
    raise exception 'shift_request_duplicate' using errcode = '22023';
  end;

  insert into public.payroll_bn_shift_events(
    week_start,
    employee_code,
    work_date,
    action,
    actor_id,
    payload
  ) values (
    v_week,
    v_employee,
    p_work_date,
    'request_submitted',
    v_uid,
    jsonb_build_object('request', to_jsonb(v_request))
  );

  v_cov := public.payroll_bn_shift_coverage(v_week);
  v_day := (
    select value
    from jsonb_array_elements(coalesce(v_cov->'dates', '[]'::jsonb))
    where value->>'work_date' = p_work_date::text
      and (
        v_group is null
        or value->>'group_name' = v_group
      )
    limit 1
  );

  return jsonb_build_object(
    'request', to_jsonb(v_request),
    'coverage', v_day
  );
end;
$$;

/**
 * Coverage of one date if a request were approved, counted inside the
 * request employee's group.
 */
create or replace function public.payroll_bn_shift_request_impact(
  p_week_start date,
  p_work_date date,
  p_employee_code text,
  p_kind text,
  p_to_shift_code text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_group text;
  v_cov jsonb;
  v_day jsonb;
  v_current public.payroll_bn_shift_entries%rowtype;
  v_from text;
  v_from_registered boolean := false;
  v_from_group text;
  v_to_group text;
  v_shifts jsonb := '[]'::jsonb;
  v_groups jsonb := '[]'::jsonb;
  v_shift jsonb;
  v_group_row jsonb;
  v_group_name text;
  v_code text;
  v_registered integer;
  v_needed integer;
  v_total integer;
  v_off integer;
begin
  v_group := public.payroll_bn_shift_employee_group(p_employee_code);
  v_cov := public.payroll_bn_shift_coverage(p_week_start);
  v_day := (
    select value
    from jsonb_array_elements(coalesce(v_cov->'dates', '[]'::jsonb))
    where value->>'work_date' = p_work_date::text
      and (
        v_group is null
        or value->>'group_name' = v_group
      )
    limit 1
  );

  if v_day is null then
    return null;
  end if;

  select * into v_current
  from public.payroll_bn_shift_entries
  where employee_code = p_employee_code
    and work_date = p_work_date;

  v_from := v_current.shift_code;
  v_from_registered := v_current.id is not null and v_current.state = 'registered';

  v_from_group := null;
  if v_from is not null then
    select q.quota_group
    into v_from_group
    from public.payroll_bn_shift_quotas q
    where q.shift_code = v_from
      and q.quota_group is not null
    order by q.iso_dow nulls last
    limit 1;
  end if;

  v_to_group := null;
  if p_kind = 'change' and p_to_shift_code is not null then
    select q.quota_group
    into v_to_group
    from public.payroll_bn_shift_quotas q
    where q.shift_code = p_to_shift_code
      and q.quota_group is not null
    order by q.iso_dow nulls last
    limit 1;
  end if;

  v_total := coalesce((v_day->>'total_staff')::integer, 0);
  v_off := coalesce((v_day->>'off_count')::integer, 0);

  if v_from_registered then
    if v_from is null then
      v_off := v_off - 1;
    else
      v_total := v_total - 1;
    end if;
  end if;

  if p_kind = 'leave' then
    v_off := v_off + 1;
  elsif p_kind = 'change' then
    v_total := v_total + 1;
  end if;

  for v_shift in
    select value from jsonb_array_elements(coalesce(v_day->'shifts', '[]'::jsonb))
  loop
    v_code := v_shift->>'code';
    v_registered := coalesce((v_shift->>'registered')::integer, 0);
    v_needed := coalesce((v_shift->>'needed')::integer, 0);

    if v_from_registered and v_from = v_code then
      v_registered := v_registered - 1;
    end if;
    if p_kind = 'change' and p_to_shift_code = v_code then
      v_registered := v_registered + 1;
    end if;

    v_shifts := v_shifts || jsonb_build_array(jsonb_build_object(
      'code', v_code,
      'shift_code', coalesce(v_shift->>'shift_code', v_code),
      'registered', v_registered,
      'needed', v_needed,
      'quota_group', v_shift->>'quota_group',
      'full', v_registered >= v_needed,
      'need_more', v_needed > v_registered
    ));
  end loop;

  for v_group_row in
    select value from jsonb_array_elements(coalesce(v_day->'quota_groups', '[]'::jsonb))
  loop
    v_group_name := v_group_row->>'quota_group';
    v_registered := coalesce((v_group_row->>'registered')::integer, 0);
    v_needed := coalesce((v_group_row->>'needed')::integer, 0);

    if v_from_registered and v_from_group = v_group_name then
      v_registered := v_registered - 1;
    end if;
    if p_kind = 'change' and v_to_group = v_group_name then
      v_registered := v_registered + 1;
    end if;

    v_groups := v_groups || jsonb_build_array(jsonb_build_object(
      'quota_group', v_group_name,
      'registered', v_registered,
      'needed', v_needed,
      'full', v_registered >= v_needed
    ));
  end loop;

  v_day := jsonb_build_object(
    'work_date', p_work_date,
    'group_name', v_group,
    'shifts', v_shifts,
    'quota_groups', v_groups,
    'off_count', v_off,
    'total_staff', v_total
  );

  return jsonb_build_object(
    'coverage', v_day,
    'warnings', public.payroll_bn_shift_date_warnings(v_day)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 8) Employee week payload: group-filtered shifts + day-off + manager flag
-- ---------------------------------------------------------------------------
create or replace function public.get_payroll_bn_shift_week(
  p_employee_code text,
  p_week_start date default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_current_week date;
  v_week date;
  v_settings public.payroll_bn_shift_settings%rowtype;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_group text;
  v_eligible boolean;
  v_status text;
  v_opens_at timestamptz;
  v_deadline timestamptz;
  v_can_edit boolean;
  v_can_request boolean;
  v_closed_dates date[];
  v_shift_types jsonb;
  v_days jsonb := '[]'::jsonb;
  v_coverage jsonb;
  v_date_cov jsonb;
  v_date date;
  v_entry public.payroll_bn_shift_entries%rowtype;
  v_my jsonb;
  v_suggestion jsonb;
  v_current jsonb := '[]'::jsonb;
  v_requests jsonb := '[]'::jsonb;
  v_day_off public.payroll_bn_employee_day_off%rowtype;
  v_day_off_counts jsonb := '[]'::jsonb;
  v_manager_groups text[] := '{}'::text[];
  v_entry_count integer := 0;
begin
  if v_employee = '' then
    raise exception 'shift_employee_required' using errcode = '22023';
  end if;

  v_current_week := public.payroll_bn_shift_week_start(v_today);
  v_week := coalesce(
    public.payroll_bn_shift_week_start(p_week_start),
    v_current_week + 7
  );

  select * into v_settings
  from public.payroll_bn_shift_settings
  where id;

  v_group := public.payroll_bn_shift_employee_group(v_employee);
  v_eligible := public.payroll_bn_shift_eligible(v_employee, v_week);
  v_opens_at := public.payroll_bn_shift_opens_at(v_week);
  v_deadline := public.payroll_bn_shift_deadline(v_week);
  v_manager_groups := public.payroll_bn_shift_manager_groups(v_employee);

  select * into v_week_row
  from public.payroll_bn_shift_weeks
  where week_start = v_week;

  v_status := coalesce(v_week_row.status, 'open');
  v_closed_dates := coalesce(v_week_row.closed_dates, '{}'::date[]);
  v_can_edit := v_eligible
    and v_status = 'open'
    and v_opens_at is not null
    and v_deadline is not null
    and now() >= v_opens_at
    and now() <= v_deadline;

  v_can_request := v_eligible
    and (v_status = 'published' or (v_deadline is not null and now() > v_deadline))
    and (v_week + 6) >= v_today;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'code', t.code,
        'label', t.label,
        'start_time', to_char(t.start_time, 'HH24:MI'),
        'end_time', case when t.end_time is null then null else to_char(t.end_time, 'HH24:MI') end,
        'sort', t.sort,
        'active', t.active
      )
      order by t.sort, t.code
    ),
    '[]'::jsonb
  )
  into v_shift_types
  from public.payroll_bn_shift_types t
  where t.active
    and (
      t.group_names is null
      or (v_group is not null and v_group = any (t.group_names))
    );

  v_coverage := public.payroll_bn_shift_coverage(v_week);

  for v_day_offset in 0..6 loop
    v_date := v_week + v_day_offset;
    v_date_cov := (
      select value
      from jsonb_array_elements(v_coverage->'dates')
      where value->>'work_date' = v_date::text
        and (
          v_group is null
          or value->>'group_name' = v_group
        )
      limit 1
    );

    select * into v_entry
    from public.payroll_bn_shift_entries
    where employee_code = v_employee
      and work_date = v_date;

    v_my := case
      when v_entry.id is null then null
      else jsonb_build_object(
        'shift_code', v_entry.shift_code,
        'state', v_entry.state,
        'source', v_entry.source,
        'previous_shift_code', v_entry.previous_shift_code
      )
    end;

    v_days := v_days || jsonb_build_array(jsonb_build_object(
      'work_date', v_date,
      'closed', v_date = any(v_closed_dates),
      'my', v_my,
      'shifts', coalesce(v_date_cov->'shifts', '[]'::jsonb),
      'quota_groups', coalesce(v_date_cov->'quota_groups', '[]'::jsonb),
      'off_count', coalesce((v_date_cov->>'off_count')::integer, 0),
      'off_full', coalesce((v_date_cov->>'off_count')::integer, 0)
        >= coalesce(v_settings.max_off_per_day, 2),
      'total_staff', coalesce((v_date_cov->>'total_staff')::integer, 0)
    ));
  end loop;

  select count(*)
  into v_entry_count
  from public.payroll_bn_shift_entries
  where employee_code = v_employee
    and week_start = v_week;

  v_suggestion := null;
  if v_entry_count = 0 then
    select jsonb_agg(
      jsonb_build_object(
        'work_date', en.work_date + 7,
        'shift_code', en.shift_code,
        'state', en.state
      )
      order by en.work_date
    )
    into v_suggestion
    from public.payroll_bn_shift_entries en
    where en.employee_code = v_employee
      and en.week_start = v_week - 7
      and en.state = 'registered';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'work_date', en.work_date,
        'shift_code', en.shift_code,
        'state', en.state,
        'source', en.source
      )
      order by en.work_date
    ),
    '[]'::jsonb
  )
  into v_current
  from public.payroll_bn_shift_entries en
  where en.employee_code = v_employee
    and en.week_start = v_current_week;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'work_date', r.work_date,
        'kind', r.kind,
        'from_shift_code', r.from_shift_code,
        'to_shift_code', r.to_shift_code,
        'reason', r.reason,
        'state', r.state,
        'decision_note', r.decision_note,
        'created_at', r.created_at,
        'decided_at', r.decided_at
      )
      order by r.created_at desc, r.id
    ),
    '[]'::jsonb
  )
  into v_requests
  from public.payroll_bn_shift_requests r
  where r.employee_code = v_employee
    and r.week_start = v_week;

  select * into v_day_off
  from public.payroll_bn_employee_day_off
  where employee_code = v_employee;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'iso_dow', d.iso_dow,
        'taken', d.taken,
        'max', coalesce(v_settings.max_off_per_day, 2)
      )
      order by d.iso_dow
    ),
    '[]'::jsonb
  )
  into v_day_off_counts
  from (
    select g.iso_dow, count(o.employee_code)::integer as taken
    from generate_series(1, 7) as g(iso_dow)
    left join public.payroll_bn_employee_day_off o
      on o.iso_dow = g.iso_dow
     and o.state in ('pending', 'approved')
     and v_group is not null
     and public.payroll_bn_shift_employee_group(o.employee_code) = v_group
    group by g.iso_dow
  ) d;

  return jsonb_build_object(
    'eligible', v_eligible,
    'week', jsonb_build_object(
      'week_start', v_week,
      'status', v_status,
      'opens_at', v_opens_at,
      'deadline', v_deadline,
      'can_edit', v_can_edit,
      'closed_dates', to_jsonb(v_closed_dates)
    ),
    'shift_types', v_shift_types,
    'days', v_days,
    'suggestion', v_suggestion,
    'current_week', v_current,
    'requests', v_requests,
    'can_request', v_can_request,
    'day_off', case
      when v_day_off.employee_code is null then null
      else jsonb_build_object(
        'iso_dow', v_day_off.iso_dow,
        'state', v_day_off.state
      )
    end,
    'day_off_counts', v_day_off_counts,
    'is_shift_manager', cardinality(v_manager_groups) > 0
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 9) Set one entry — one shared body, old + manager wrappers stay identical
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_shift_set_entry_internal(
  p_week_start date,
  p_employee_code text,
  p_work_date date,
  p_shift_code text,
  p_source text,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_week date := public.payroll_bn_shift_week_start(p_week_start);
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_shift text := nullif(btrim(coalesce(p_shift_code, '')), '');
  v_group text;
  v_entry public.payroll_bn_shift_entries%rowtype;
begin
  if v_week is null or p_work_date is null
     or p_work_date < v_week or p_work_date > v_week + 6 then
    raise exception 'payroll_shift_invalid_date' using errcode = '22023';
  end if;

  if v_employee = '' then
    raise exception 'shift_employee_required' using errcode = '22023';
  end if;

  if not public.payroll_bn_shift_eligible(v_employee, v_week) then
    raise exception 'shift_not_eligible' using errcode = '22023';
  end if;

  v_group := public.payroll_bn_shift_employee_group(v_employee);

  if v_shift is not null and not public.payroll_bn_shift_code_allowed(v_shift, v_group) then
    raise exception 'shift_invalid_shift' using errcode = '22023';
  end if;

  insert into public.payroll_bn_shift_weeks(week_start, status)
  values (v_week, 'open')
  on conflict (week_start) do nothing;

  insert into public.payroll_bn_shift_entries as entry(
    week_start,
    employee_code,
    work_date,
    shift_code,
    state,
    source,
    previous_shift_code,
    updated_by,
    day_off_created
  ) values (
    v_week,
    v_employee,
    p_work_date,
    v_shift,
    'registered',
    coalesce(nullif(btrim(coalesce(p_source, '')), ''), 'manager'),
    null,
    p_actor_id,
    false
  )
  on conflict (employee_code, work_date) do update
  set week_start = excluded.week_start,
      shift_code = excluded.shift_code,
      state = 'registered',
      source = excluded.source,
      previous_shift_code = case
        when entry.source = 'employee'
             and entry.shift_code is distinct from excluded.shift_code
          then entry.shift_code
        else entry.previous_shift_code
      end,
      updated_by = excluded.updated_by,
      day_off_created = false,
      day_off_touched = false
  returning * into v_entry;

  return jsonb_build_object('entry', to_jsonb(v_entry));
end;
$$;

create or replace function public.set_payroll_bn_shift_entry(
  p_week_start date,
  p_employee_code text,
  p_work_date date,
  p_shift_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not public.payroll_mission_admin_allowed(v_uid) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  return public.payroll_bn_shift_set_entry_internal(
    p_week_start,
    p_employee_code,
    p_work_date,
    p_shift_code,
    'manager',
    v_uid
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 10) Publish — shared body for the authenticated and manager paths
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_shift_publish_internal(
  p_week_start date,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_week date := public.payroll_bn_shift_week_start(p_week_start);
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_closed_dates date[];
begin
  if v_week is null then
    raise exception 'payroll_shift_week_required' using errcode = '22023';
  end if;

  insert into public.payroll_bn_shift_weeks(week_start, status)
  values (v_week, 'open')
  on conflict (week_start) do nothing;

  select * into v_week_row
  from public.payroll_bn_shift_weeks
  where week_start = v_week
  for update;

  v_closed_dates := coalesce(v_week_row.closed_dates, '{}'::date[]);

  -- Carry the previous week's registered entries for eligible employees who
  -- still have no entry for this week. Nothing is auto-promoted: existing
  -- waitlist rows stay waitlist for the manager to resolve.
  insert into public.payroll_bn_shift_entries(
    week_start,
    employee_code,
    work_date,
    shift_code,
    state,
    source,
    previous_shift_code,
    updated_by
  )
  select
    v_week,
    prev.employee_code,
    prev.work_date + 7,
    prev.shift_code,
    'registered',
    'carried',
    null,
    p_actor_id
  from public.payroll_bn_shift_entries prev
  where prev.week_start = v_week - 7
    and prev.state = 'registered'
    and prev.work_date + 7 between v_week and v_week + 6
    and (prev.work_date + 7) <> all (v_closed_dates)
    and public.payroll_bn_shift_eligible(prev.employee_code, v_week)
    and not exists (
      select 1
      from public.payroll_bn_shift_entries current_entry
      where current_entry.employee_code = prev.employee_code
        and current_entry.week_start = v_week
    )
  on conflict (employee_code, work_date) do nothing;

  update public.payroll_bn_shift_weeks
  set status = 'published',
      published_at = now(),
      published_by = p_actor_id
  where week_start = v_week
  returning * into v_week_row;

  return jsonb_build_object('week', to_jsonb(v_week_row));
end;
$$;

create or replace function public.publish_payroll_bn_shift_week(p_week_start date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not public.payroll_mission_admin_allowed(v_uid) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  return public.payroll_bn_shift_publish_internal(p_week_start, v_uid);
end;
$$;

-- ---------------------------------------------------------------------------
-- 11) Decide a change/leave request — shared body
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_shift_decide_request_internal(
  p_request_id uuid,
  p_approve boolean,
  p_note text,
  p_actor_id uuid,
  p_enforce_date_lock boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_approve boolean := coalesce(p_approve, false);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_request public.payroll_bn_shift_requests%rowtype;
  v_entry public.payroll_bn_shift_entries%rowtype;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_cov jsonb;
  v_day jsonb;
  v_warnings jsonb;
  v_group text;
begin
  if p_request_id is null then
    raise exception 'shift_request_not_found' using errcode = 'P0002';
  end if;

  if v_note is not null and length(v_note) > 1000 then
    raise exception 'shift_request_note_too_long' using errcode = '22023';
  end if;

  select * into v_request
  from public.payroll_bn_shift_requests
  where id = p_request_id
  for update;

  if v_request.id is null then
    raise exception 'shift_request_not_found' using errcode = 'P0002';
  end if;

  if v_request.state <> 'pending' then
    raise exception 'shift_request_not_pending' using errcode = '22023';
  end if;

  if p_enforce_date_lock then
    select * into v_week_row
    from public.payroll_bn_shift_weeks
    where week_start = v_request.week_start;

    if v_week_row.status = 'published' and v_request.work_date <= v_today then
      raise exception 'shift_date_locked' using errcode = '42501';
    end if;
  end if;

  if v_approve then
    select * into v_entry
    from public.payroll_bn_shift_entries
    where employee_code = v_request.employee_code
      and work_date = v_request.work_date;

    -- The employee (or a manager) may have changed the cell while the request
    -- was pending. The request stays pending until the manager resolves it.
    if (v_entry.id is null and v_request.from_shift_code is not null)
       or (v_entry.id is not null
           and v_entry.shift_code is distinct from v_request.from_shift_code) then
      raise exception 'shift_request_stale' using errcode = '22023';
    end if;

    perform public.payroll_bn_shift_set_entry_internal(
      v_request.week_start,
      v_request.employee_code,
      v_request.work_date,
      case when v_request.kind = 'leave' then null else v_request.to_shift_code end,
      'manager',
      p_actor_id
    );

    update public.payroll_bn_shift_requests
    set state = 'approved',
        decided_by = p_actor_id,
        decided_at = now(),
        decision_note = v_note
    where id = v_request.id
    returning * into v_request;
  else
    update public.payroll_bn_shift_requests
    set state = 'rejected',
        decided_by = p_actor_id,
        decided_at = now(),
        decision_note = v_note
    where id = v_request.id
    returning * into v_request;
  end if;

  v_group := public.payroll_bn_shift_employee_group(v_request.employee_code);
  v_cov := public.payroll_bn_shift_coverage(v_request.week_start);
  v_day := (
    select value
    from jsonb_array_elements(coalesce(v_cov->'dates', '[]'::jsonb))
    where value->>'work_date' = v_request.work_date::text
      and (
        v_group is null
        or value->>'group_name' = v_group
      )
    limit 1
  );
  v_warnings := public.payroll_bn_shift_date_warnings(v_day);

  insert into public.payroll_bn_shift_events(
    week_start,
    employee_code,
    work_date,
    action,
    actor_id,
    payload
  ) values (
    v_request.week_start,
    v_request.employee_code,
    v_request.work_date,
    case when v_approve then 'request_approved' else 'request_rejected' end,
    p_actor_id,
    jsonb_build_object(
      'request', to_jsonb(v_request),
      'warnings', v_warnings
    )
  );

  return jsonb_build_object(
    'request', to_jsonb(v_request),
    'coverage', v_day,
    'warnings', v_warnings
  );
end;
$$;

create or replace function public.decide_payroll_bn_shift_request(
  p_request_id uuid,
  p_approve boolean,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not public.payroll_mission_admin_allowed(v_uid) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  return public.payroll_bn_shift_decide_request_internal(
    p_request_id,
    p_approve,
    p_note,
    v_uid,
    false
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 12) Employee day-off submission (service_role only)
-- ---------------------------------------------------------------------------
create or replace function public.submit_payroll_bn_day_off(
  p_employee_code text,
  p_iso_dow integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_group text;
  v_settings public.payroll_bn_shift_settings%rowtype;
  v_existing public.payroll_bn_employee_day_off%rowtype;
  v_taken integer := 0;
  v_max integer;
  v_row public.payroll_bn_employee_day_off%rowtype;
begin
  if v_employee = '' then
    raise exception 'shift_employee_required' using errcode = '22023';
  end if;

  if p_iso_dow is null or p_iso_dow < 1 or p_iso_dow > 7 then
    raise exception 'day_off_invalid_dow' using errcode = '22023';
  end if;

  if not public.payroll_bn_shift_eligible(v_employee, null) then
    raise exception 'shift_not_eligible' using errcode = '22023';
  end if;

  select * into v_settings
  from public.payroll_bn_shift_settings
  where id;

  v_group := public.payroll_bn_shift_employee_group(v_employee);
  v_max := coalesce(v_settings.max_off_per_day, 2);

  -- Serialise the group/day count across employees so two simultaneous
  -- choices cannot both take the last slot.
  perform pg_advisory_xact_lock(
    hashtextextended(
      'payroll_bn_day_off:' || coalesce(v_group, '') || ':' || p_iso_dow::text,
      0
    )
  );

  select * into v_existing
  from public.payroll_bn_employee_day_off
  where employee_code = v_employee
  for update;

  if v_existing.employee_code is not null and v_existing.state <> 'rejected' then
    raise exception 'day_off_already_set' using errcode = '22023';
  end if;

  select count(distinct o.employee_code)
  into v_taken
  from public.payroll_bn_employee_day_off o
  where o.iso_dow = p_iso_dow
    and o.state in ('pending', 'approved')
    and o.employee_code <> v_employee
    and (
      v_group is null
      or public.payroll_bn_shift_employee_group(o.employee_code) = v_group
    );

  if v_taken >= v_max then
    raise exception 'day_off_full' using errcode = '22023';
  end if;

  insert into public.payroll_bn_employee_day_off(
    employee_code,
    iso_dow,
    state,
    submitted_at,
    decided_by_code,
    decided_at,
    decision_note
  ) values (
    v_employee,
    p_iso_dow,
    'pending',
    now(),
    null,
    null,
    null
  )
  on conflict (employee_code) do update
  set iso_dow = excluded.iso_dow,
      state = 'pending',
      submitted_at = now(),
      decided_by_code = null,
      decided_at = null,
      decision_note = null
  returning * into v_row;

  return jsonb_build_object('day_off', to_jsonb(v_row));
end;
$$;

-- ---------------------------------------------------------------------------
-- 13) Manager board (service_role only; manager code comes from the session)
-- ---------------------------------------------------------------------------
create or replace function public.get_payroll_bn_shift_manager_board(
  p_manager_code text,
  p_week_start date,
  p_group text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_group text := btrim(coalesce(p_group, ''));
  v_week date := public.payroll_bn_shift_week_start(p_week_start);
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_manager_groups text[] := '{}'::text[];
  v_settings public.payroll_bn_shift_settings%rowtype;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_employees jsonb := '[]'::jsonb;
  v_employee record;
  v_entry public.payroll_bn_shift_entries%rowtype;
  v_entries jsonb;
  v_day_offset integer;
  v_date date;
  v_staff integer;
  v_off integer;
  v_staffing jsonb := '[]'::jsonb;
  v_pending_day_offs jsonb := '[]'::jsonb;
  v_pending_requests jsonb := '[]'::jsonb;
  v_late jsonb := '[]'::jsonb;
  v_grace integer := 0;
  v_shift_types jsonb;
  -- employee_code -> latest-period group, resolved once per board call.
  v_group_map jsonb := '{}'::jsonb;
begin
  v_manager_groups := public.payroll_bn_shift_manager_groups(v_manager);

  if v_group = '' or not (v_group = any (v_manager_groups)) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  if v_week is null then
    raise exception 'payroll_shift_week_required' using errcode = '22023';
  end if;

  select * into v_settings
  from public.payroll_bn_shift_settings
  where id;
  v_grace := coalesce(v_settings.late_grace_minutes, 0);

  select coalesce(jsonb_object_agg(e.employee_code, e.group_name), '{}'::jsonb)
  into v_group_map
  from (
    select p.id
    from public.payroll_bn_periods p
    order by p.date_from desc, p.created_at desc
    limit 1
  ) lp
  join public.payroll_bn_period_employees e on e.period_id = lp.id;

  select * into v_week_row
  from public.payroll_bn_shift_weeks
  where week_start = v_week;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'code', t.code,
        'label', t.label,
        'start_time', to_char(t.start_time, 'HH24:MI'),
        'end_time', case when t.end_time is null then null else to_char(t.end_time, 'HH24:MI') end,
        'sort', t.sort,
        'active', t.active,
        'group_names', to_jsonb(t.group_names)
      )
      order by t.sort, t.code
    ),
    '[]'::jsonb
  )
  into v_shift_types
  from public.payroll_bn_shift_types t
  where t.active
    and (t.group_names is null or v_group = any (t.group_names));

  for v_employee in
    with latest_period as (
      select p.id
      from public.payroll_bn_periods p
      order by p.date_from desc, p.created_at desc
      limit 1
    )
    select e.employee_code, e.employee_name, e.employment_type, e.group_name
    from latest_period lp
    join public.payroll_bn_period_employees e on e.period_id = lp.id
    where e.group_name = v_group
      and (e.end_date is null or e.end_date >= v_week)
    order by e.employee_code
  loop
    v_entries := '[]'::jsonb;

    for v_day_offset in 0..6 loop
      v_date := v_week + v_day_offset;

      select * into v_entry
      from public.payroll_bn_shift_entries
      where employee_code = v_employee.employee_code
        and work_date = v_date;

      v_entries := v_entries || jsonb_build_array(jsonb_build_object(
        'work_date', v_date,
        'shift_code', v_entry.shift_code,
        'state', v_entry.state,
        'source', v_entry.source,
        'previous_shift_code', v_entry.previous_shift_code,
        'has_entry', v_entry.id is not null
      ));
    end loop;

    v_employees := v_employees || jsonb_build_array(jsonb_build_object(
      'employee_code', v_employee.employee_code,
      'employee_name', v_employee.employee_name,
      'employment_type', v_employee.employment_type,
      'group_name', v_employee.group_name,
      'entries', v_entries
    ));
  end loop;

  for v_day_offset in 0..6 loop
    v_date := v_week + v_day_offset;

    select
      count(*) filter (where en.shift_code is not null),
      count(*) filter (where en.shift_code is null)
    into v_staff, v_off
    from public.payroll_bn_shift_entries en
    where en.week_start = v_week
      and en.work_date = v_date
      and en.state = 'registered'
      and (v_group_map->>en.employee_code) = v_group;

    v_staffing := v_staffing || jsonb_build_array(jsonb_build_object(
      'work_date', v_date,
      'staff', coalesce(v_staff, 0),
      'off_count', coalesce(v_off, 0),
      'min_staff_per_day', coalesce(v_settings.min_staff_per_day, 5),
      'max_off_per_day', coalesce(v_settings.max_off_per_day, 2),
      'below_min_staff', coalesce(v_staff, 0) < coalesce(v_settings.min_staff_per_day, 5),
      'off_full', coalesce(v_off, 0) >= coalesce(v_settings.max_off_per_day, 2)
    ));
  end loop;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'employee_code', d.employee_code,
        'employee_name', public.payroll_bn_shift_employee_name(d.employee_code),
        'iso_dow', d.iso_dow,
        'state', d.state,
        'submitted_at', d.submitted_at
      )
      order by d.submitted_at, d.employee_code
    ),
    '[]'::jsonb
  )
  into v_pending_day_offs
  from public.payroll_bn_employee_day_off d
  where d.state = 'pending'
    and (v_group_map->>d.employee_code) = v_group;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'week_start', r.week_start,
        'work_date', r.work_date,
        'employee_code', r.employee_code,
        'employee_name', public.payroll_bn_shift_employee_name(r.employee_code),
        'kind', r.kind,
        'from_shift_code', r.from_shift_code,
        'to_shift_code', r.to_shift_code,
        'reason', r.reason,
        'state', r.state,
        'decision_note', r.decision_note,
        'created_at', r.created_at,
        'impact', public.payroll_bn_shift_request_impact(
          r.week_start,
          r.work_date,
          r.employee_code,
          r.kind,
          r.to_shift_code
        )
      )
      order by r.created_at desc, r.id
    ),
    '[]'::jsonb
  )
  into v_pending_requests
  from public.payroll_bn_shift_requests r
  where r.week_start = v_week
    and r.state = 'pending'
    and (v_group_map->>r.employee_code) = v_group;

  with late_rows as (
    select
      en.employee_code,
      public.payroll_bn_shift_employee_name(en.employee_code) as employee_name,
      en.work_date,
      en.shift_code,
      st.start_time,
      (
        select ev.server_received_at
        from public.payroll_bn_attendance_events ev
        where ev.employee_code = en.employee_code
          and ev.work_date = en.work_date
          and ev.decision = 'accepted'
          and ev.event_kind = 'in'
        order by ev.server_received_at asc
        limit 1
      ) as check_in_at
    from public.payroll_bn_shift_entries en
    join public.payroll_bn_shift_weeks w on w.week_start = en.week_start
    join public.payroll_bn_shift_types st on st.code = en.shift_code
    where en.week_start = v_week
      and w.status = 'published'
      and en.state = 'registered'
      and en.shift_code is not null
      and en.work_date <= v_today
      and (v_group_map->>en.employee_code) = v_group
  ), computed as (
    select
      lr.employee_code,
      lr.employee_name,
      lr.work_date,
      lr.shift_code,
      lr.start_time,
      lr.check_in_at,
      case
        when lr.start_time is null or lr.check_in_at is null then null
        else greatest(
          0,
          floor(
            extract(epoch from (
              (lr.check_in_at at time zone 'Asia/Ho_Chi_Minh')::time - lr.start_time
            )) / 60
          )::integer
        )
      end as minutes_late
    from late_rows lr
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'employee_code', c.employee_code,
        'employee_name', c.employee_name,
        'work_date', c.work_date,
        'shift_code', c.shift_code,
        'shift_start', to_char(c.start_time, 'HH24:MI'),
        'check_in_at', c.check_in_at,
        'minutes_late', c.minutes_late
      )
      order by c.work_date, c.employee_code
    ),
    '[]'::jsonb
  )
  into v_late
  from computed c
  where c.minutes_late is not null
    and c.minutes_late > v_grace;

  return jsonb_build_object(
    'week_start', v_week,
    'group_name', v_group,
    'week', case when v_week_row.week_start is null then null else to_jsonb(v_week_row) end,
    'settings', jsonb_build_object(
      'max_off_per_day', coalesce(v_settings.max_off_per_day, 2),
      'min_staff_per_day', coalesce(v_settings.min_staff_per_day, 5),
      'late_grace_minutes', v_grace
    ),
    'shift_types', v_shift_types,
    'employees', v_employees,
    'staffing', v_staffing,
    'pending_day_offs', v_pending_day_offs,
    'pending_requests', v_pending_requests,
    'late', v_late
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 14) Manager actions (service_role only; each checks manager groups)
-- ---------------------------------------------------------------------------
create or replace function public.manager_set_payroll_bn_shift_entry(
  p_manager_code text,
  p_employee_code text,
  p_work_date date,
  p_shift_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_group text;
  v_week date;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_result jsonb;
begin
  v_group := public.payroll_bn_shift_employee_group(v_employee);

  if v_group is null
     or v_employee = v_manager
     or not (v_group = any (public.payroll_bn_shift_manager_groups(v_manager))) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  v_week := public.payroll_bn_shift_week_start(p_work_date);

  if p_work_date is not null then
    select * into v_week_row
    from public.payroll_bn_shift_weeks
    where week_start = v_week;

    -- Past cells are never back-filled, even in an open week. Today is only
    -- locked once the week is published. Closed dates are never editable.
    if p_work_date < v_today then
      raise exception 'shift_date_locked' using errcode = '42501';
    end if;

    if p_work_date = v_today and v_week_row.status = 'published' then
      raise exception 'shift_date_locked' using errcode = '42501';
    end if;

    if p_work_date = any (coalesce(v_week_row.closed_dates, '{}'::date[])) then
      raise exception 'shift_date_locked' using errcode = '42501';
    end if;
  end if;

  v_result := public.payroll_bn_shift_set_entry_internal(
    v_week,
    v_employee,
    p_work_date,
    p_shift_code,
    'manager',
    null
  );

  -- The entry trigger already keeps the full row history; this extra event
  -- carries the manager employee code (there is no auth.users row for a psp_
  -- session, and updated_by must stay null for manager edits).
  insert into public.payroll_bn_shift_events(
    week_start,
    employee_code,
    work_date,
    action,
    actor_id,
    payload
  ) values (
    v_week,
    v_employee,
    p_work_date,
    'manager_entry_set',
    null,
    jsonb_build_object(
      'manager_code', v_manager,
      'entry', v_result->'entry'
    )
  );

  return v_result;
end;
$$;

create or replace function public.manager_copy_payroll_bn_shift_week(
  p_manager_code text,
  p_week_start date,
  p_group text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_group text := btrim(coalesce(p_group, ''));
  v_week date := public.payroll_bn_shift_week_start(p_week_start);
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_employee record;
  v_day_offset integer;
  v_date date;
  v_iso integer;
  v_existing public.payroll_bn_shift_entries%rowtype;
  v_previous public.payroll_bn_shift_entries%rowtype;
  v_day_off public.payroll_bn_employee_day_off%rowtype;
  v_shift_code text;
  v_cells integer := 0;
  v_previous_cells integer := 0;
  v_off_cells integer := 0;
  v_existing_cells integer := 0;
  v_locked_cells integer := 0;
  v_employees integer := 0;
begin
  if v_group = ''
     or not (v_group = any (public.payroll_bn_shift_manager_groups(v_manager))) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  if v_week is null then
    raise exception 'payroll_shift_week_required' using errcode = '22023';
  end if;

  insert into public.payroll_bn_shift_weeks(week_start, status)
  values (v_week, 'open')
  on conflict (week_start) do nothing;

  select * into v_week_row
  from public.payroll_bn_shift_weeks
  where week_start = v_week;

  for v_employee in
    with latest_period as (
      select p.id
      from public.payroll_bn_periods p
      order by p.date_from desc, p.created_at desc
      limit 1
    )
    select e.employee_code
    from latest_period lp
    join public.payroll_bn_period_employees e on e.period_id = lp.id
    where e.group_name = v_group
      and (e.end_date is null or e.end_date >= v_week)
    order by e.employee_code
  loop
    v_employees := v_employees + 1;

    select * into v_day_off
    from public.payroll_bn_employee_day_off
    where employee_code = v_employee.employee_code;

    for v_day_offset in 0..6 loop
      v_date := v_week + v_day_offset;
      v_iso := extract(isodow from v_date)::integer;

      -- Same lock rule as manager_set_payroll_bn_shift_entry: never back-fill
      -- any past date, never touch a closed date, and lock today only once the
      -- week is published.
      if v_date < v_today
         or (v_date = v_today and v_week_row.status = 'published')
         or v_date = any (coalesce(v_week_row.closed_dates, '{}'::date[])) then
        v_locked_cells := v_locked_cells + 1;
        continue;
      end if;

      select * into v_existing
      from public.payroll_bn_shift_entries
      where employee_code = v_employee.employee_code
        and work_date = v_date;

      if v_existing.id is not null then
        v_existing_cells := v_existing_cells + 1;
        continue;
      end if;

      if v_day_off.employee_code is not null
         and v_day_off.state = 'approved'
         and v_day_off.iso_dow = v_iso then
        v_shift_code := null;
        v_off_cells := v_off_cells + 1;
      else
        select * into v_previous
        from public.payroll_bn_shift_entries
        where employee_code = v_employee.employee_code
          and work_date = v_date - 7
          and state = 'registered';

        if v_previous.id is null then
          continue;
        end if;

        v_shift_code := v_previous.shift_code;
        v_previous_cells := v_previous_cells + 1;
      end if;

      insert into public.payroll_bn_shift_entries(
        week_start,
        employee_code,
        work_date,
        shift_code,
        state,
        source,
        previous_shift_code,
        updated_by
      ) values (
        v_week,
        v_employee.employee_code,
        v_date,
        v_shift_code,
        'registered',
        'carried',
        null,
        null
      )
      on conflict (employee_code, work_date) do nothing;

      v_cells := v_cells + 1;
    end loop;
  end loop;

  return jsonb_build_object(
    'week_start', v_week,
    'group_name', v_group,
    'employees', v_employees,
    'cells_added', v_cells,
    'cells_from_previous', v_previous_cells,
    'cells_off', v_off_cells,
    'cells_existing', v_existing_cells,
    'cells_locked', v_locked_cells
  );
end;
$$;

create or replace function public.manager_publish_payroll_bn_shift_week(
  p_manager_code text,
  p_week_start date
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_groups text[] := '{}'::text[];
  v_eligible text[] := '{}'::text[];
begin
  v_groups := public.payroll_bn_shift_manager_groups(v_manager);

  if cardinality(v_groups) = 0 then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  -- Publishing the whole week also carries entries for every eligible group.
  -- Only a manager responsible for ALL eligible groups may do that.
  select coalesce(s.eligible_groups, '{}'::text[])
  into v_eligible
  from public.payroll_bn_shift_settings s
  where s.id;
  v_eligible := coalesce(v_eligible, '{}'::text[]);

  if exists (
    select 1
    from unnest(v_eligible) as g(value)
    where btrim(g.value) <> ''
      and not (btrim(g.value) = any (v_groups))
  ) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  return public.payroll_bn_shift_publish_internal(p_week_start, null);
end;
$$;

create or replace function public.manager_decide_payroll_bn_shift_request(
  p_manager_code text,
  p_request_id uuid,
  p_approve boolean,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_target_employee text;
  v_group text;
begin
  if p_request_id is not null then
    select r.employee_code, public.payroll_bn_shift_employee_group(r.employee_code)
    into v_target_employee, v_group
    from public.payroll_bn_shift_requests r
    where r.id = p_request_id;
  end if;

  if v_group is null
     or v_target_employee = v_manager
     or not (v_group = any (public.payroll_bn_shift_manager_groups(v_manager))) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  return public.payroll_bn_shift_decide_request_internal(
    p_request_id,
    p_approve,
    p_note,
    null,
    true
  );
end;
$$;

create or replace function public.manager_decide_payroll_bn_day_off(
  p_manager_code text,
  p_employee_code text,
  p_approve boolean,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_approve boolean := coalesce(p_approve, false);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_group text;
  v_row public.payroll_bn_employee_day_off%rowtype;
  v_week record;
  v_target_date date;
  v_existing public.payroll_bn_shift_entries%rowtype;
  v_max integer := 2;
  v_taken integer := 0;
  v_updated integer := 0;
  v_created integer := 0;
  v_removed integer := 0;
  v_skipped_pending integer := 0;
  v_skipped_waitlist integer := 0;
  v_row_count integer := 0;
begin
  v_group := public.payroll_bn_shift_employee_group(v_employee);

  if v_group is null
     or v_employee = v_manager
     or not (v_group = any (public.payroll_bn_shift_manager_groups(v_manager))) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  if v_note is not null and length(v_note) > 500 then
    raise exception 'day_off_note_too_long' using errcode = '22023';
  end if;

  select * into v_row
  from public.payroll_bn_employee_day_off
  where employee_code = v_employee
  for update;

  if v_row.employee_code is null then
    raise exception 'day_off_not_found' using errcode = 'P0002';
  end if;

  if v_row.state = 'pending' then
    if v_approve then
      -- Same group/day lock as submit_payroll_bn_day_off: approval re-checks
      -- the max and writes under the same serialisation.
      perform pg_advisory_xact_lock(
        hashtextextended(
          'payroll_bn_day_off:' || coalesce(v_group, '') || ':' || v_row.iso_dow::text,
          0
        )
      );

      select coalesce(s.max_off_per_day, 2)
      into v_max
      from public.payroll_bn_shift_settings s
      where s.id;

      select count(distinct o.employee_code)
      into v_taken
      from public.payroll_bn_employee_day_off o
      where o.iso_dow = v_row.iso_dow
        and o.state in ('pending', 'approved')
        and o.employee_code <> v_employee
        and public.payroll_bn_shift_employee_group(o.employee_code) = v_group;

      if v_taken >= coalesce(v_max, 2) then
        raise exception 'day_off_full' using errcode = '22023';
      end if;

      update public.payroll_bn_employee_day_off
      set state = 'approved',
          decided_by_code = v_manager,
          decided_at = now(),
          decision_note = v_note
      where employee_code = v_employee
      returning * into v_row;

      -- Only OPEN weeks are touched: a published week is never rewritten by a
      -- fixed day-off approval. Inside open weeks, waitlist cells and cells
      -- with a pending change/leave request are left alone.
      for v_week in
        select w.week_start
        from public.payroll_bn_shift_weeks w
        where w.status = 'open'
        order by w.week_start
      loop
        v_target_date := v_week.week_start + (v_row.iso_dow - 1);

        if v_target_date <= v_today or v_target_date > v_week.week_start + 6 then
          continue;
        end if;

        if exists (
          select 1
          from public.payroll_bn_shift_requests r
          where r.employee_code = v_employee
            and r.work_date = v_target_date
            and r.state = 'pending'
        ) then
          v_skipped_pending := v_skipped_pending + 1;
          continue;
        end if;

        select * into v_existing
        from public.payroll_bn_shift_entries
        where employee_code = v_employee
          and work_date = v_target_date;

        if v_existing.id is not null and v_existing.state = 'waitlist' then
          v_skipped_waitlist := v_skipped_waitlist + 1;
          continue;
        end if;

        update public.payroll_bn_shift_entries en
        set shift_code = null,
            state = 'registered',
            source = 'manager',
            previous_shift_code = en.shift_code,
            updated_by = null,
            day_off_created = false,
            day_off_touched = true
        where en.employee_code = v_employee
          and en.work_date = v_target_date
          and en.source in ('employee', 'carried');

        get diagnostics v_row_count = row_count;
        v_updated := v_updated + v_row_count;

        select * into v_existing
        from public.payroll_bn_shift_entries
        where employee_code = v_employee
          and work_date = v_target_date;

        if v_existing.id is null then
          insert into public.payroll_bn_shift_entries(
            week_start,
            employee_code,
            work_date,
            shift_code,
            state,
            source,
            previous_shift_code,
            updated_by,
            day_off_created
          ) values (
            v_week.week_start,
            v_employee,
            v_target_date,
            null,
            'registered',
            'manager',
            null,
            null,
            true
          )
          on conflict (employee_code, work_date) do nothing;

          get diagnostics v_row_count = row_count;
          v_created := v_created + v_row_count;
        end if;
      end loop;
    else
      update public.payroll_bn_employee_day_off
      set state = 'rejected',
          decided_by_code = v_manager,
          decided_at = now(),
          decision_note = v_note
      where employee_code = v_employee
      returning * into v_row;
    end if;
  elsif v_row.state = 'approved' and not v_approve then
    -- Revoking a previously approved choice: restore the employee cells that
    -- approval turned into off, and delete only the cells approval created.
    for v_week in
      select w.week_start
      from public.payroll_bn_shift_weeks w
      where w.status = 'open'
      order by w.week_start
    loop
      v_target_date := v_week.week_start + (v_row.iso_dow - 1);

      if v_target_date <= v_today or v_target_date > v_week.week_start + 6 then
        continue;
      end if;

      update public.payroll_bn_shift_entries en
      set shift_code = en.previous_shift_code,
          previous_shift_code = null,
          state = 'registered',
          source = 'employee',
          updated_by = null,
          day_off_created = false,
          day_off_touched = false
      where en.employee_code = v_employee
        and en.work_date = v_target_date
        and en.source = 'manager'
        and en.shift_code is null
        and en.day_off_touched = true;

      get diagnostics v_row_count = row_count;
      v_updated := v_updated + v_row_count;

      delete from public.payroll_bn_shift_entries en
      where en.employee_code = v_employee
        and en.work_date = v_target_date
        and en.source = 'manager'
        and en.shift_code is null
        and en.day_off_created = true;

      get diagnostics v_row_count = row_count;
      v_removed := v_removed + v_row_count;
    end loop;

    update public.payroll_bn_employee_day_off
    set state = 'rejected',
        decided_by_code = v_manager,
        decided_at = now(),
        decision_note = v_note
    where employee_code = v_employee
    returning * into v_row;
  else
    raise exception 'day_off_not_pending' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'day_off', to_jsonb(v_row),
    'cells_updated', v_updated,
    'cells_created', v_created,
    'cells_removed', v_removed,
    'cells_skipped_pending', v_skipped_pending,
    'cells_skipped_waitlist', v_skipped_waitlist
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 15) Grants: new manager functions are service_role only
-- ---------------------------------------------------------------------------
revoke all on function public.payroll_bn_shift_manager_groups(text)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_manager_groups(text)
  to service_role;

revoke all on function public.payroll_bn_shift_employee_group(text)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_employee_group(text)
  to service_role;

revoke all on function public.payroll_bn_shift_code_allowed(text, text)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_code_allowed(text, text)
  to service_role;

revoke all on function public.payroll_bn_shift_coverage(date)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_coverage(date)
  to service_role;

revoke all on function public.payroll_bn_shift_date_warnings(jsonb)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_date_warnings(jsonb)
  to service_role;

revoke all on function public.submit_payroll_bn_shift_registration(text, date, jsonb)
  from public, anon, authenticated;
grant execute on function public.submit_payroll_bn_shift_registration(text, date, jsonb)
  to service_role;

revoke all on function public.submit_payroll_bn_shift_request(text, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.submit_payroll_bn_shift_request(text, date, text, text, text)
  to service_role;

revoke all on function public.payroll_bn_shift_request_impact(date, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_request_impact(date, date, text, text, text)
  to service_role;

revoke all on function public.get_payroll_bn_shift_week(text, date)
  from public, anon, authenticated;
grant execute on function public.get_payroll_bn_shift_week(text, date)
  to service_role;

revoke all on function public.payroll_bn_shift_set_entry_internal(date, text, date, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_set_entry_internal(date, text, date, text, text, uuid)
  to service_role;

revoke all on function public.set_payroll_bn_shift_entry(date, text, date, text)
  from public, anon, authenticated;
grant execute on function public.set_payroll_bn_shift_entry(date, text, date, text)
  to authenticated, service_role;

revoke all on function public.payroll_bn_shift_publish_internal(date, uuid)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_publish_internal(date, uuid)
  to service_role;

revoke all on function public.publish_payroll_bn_shift_week(date)
  from public, anon, authenticated;
grant execute on function public.publish_payroll_bn_shift_week(date)
  to authenticated, service_role;

revoke all on function public.payroll_bn_shift_decide_request_internal(uuid, boolean, text, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_shift_decide_request_internal(uuid, boolean, text, uuid, boolean)
  to service_role;

revoke all on function public.decide_payroll_bn_shift_request(uuid, boolean, text)
  from public, anon, authenticated;
grant execute on function public.decide_payroll_bn_shift_request(uuid, boolean, text)
  to authenticated;

revoke all on function public.submit_payroll_bn_day_off(text, integer)
  from public, anon, authenticated;
grant execute on function public.submit_payroll_bn_day_off(text, integer)
  to service_role;

revoke all on function public.get_payroll_bn_shift_manager_board(text, date, text)
  from public, anon, authenticated;
grant execute on function public.get_payroll_bn_shift_manager_board(text, date, text)
  to service_role;

revoke all on function public.manager_set_payroll_bn_shift_entry(text, text, date, text)
  from public, anon, authenticated;
grant execute on function public.manager_set_payroll_bn_shift_entry(text, text, date, text)
  to service_role;

revoke all on function public.manager_copy_payroll_bn_shift_week(text, date, text)
  from public, anon, authenticated;
grant execute on function public.manager_copy_payroll_bn_shift_week(text, date, text)
  to service_role;

revoke all on function public.manager_publish_payroll_bn_shift_week(text, date)
  from public, anon, authenticated;
grant execute on function public.manager_publish_payroll_bn_shift_week(text, date)
  to service_role;

revoke all on function public.manager_decide_payroll_bn_shift_request(text, uuid, boolean, text)
  from public, anon, authenticated;
grant execute on function public.manager_decide_payroll_bn_shift_request(text, uuid, boolean, text)
  to service_role;

revoke all on function public.manager_decide_payroll_bn_day_off(text, text, boolean, text)
  from public, anon, authenticated;
grant execute on function public.manager_decide_payroll_bn_day_off(text, text, boolean, text)
  to service_role;

comment on function public.payroll_bn_shift_manager_groups(text) is
  'Active manager groups for one employee code; empty when not an active shift manager.';
comment on function public.submit_payroll_bn_day_off(text, integer) is
  'Employee fixed weekly day-off choice. service_role only. Errors: day_off_already_set, day_off_full, shift_not_eligible.';
comment on function public.get_payroll_bn_shift_manager_board(text, date, text) is
  'Manager board for one group. service_role only; manager code must own the group. Read-only late list, never writes attendance.';
comment on function public.manager_set_payroll_bn_shift_entry(text, text, date, text) is
  'Manager set/clear one cell. service_role only. Forbids any past date, today in a published week, and closed dates with shift_date_locked.';
comment on function public.manager_copy_payroll_bn_shift_week(text, date, text) is
  'Fill only missing cells from the previous week; approved fixed day off becomes off; never overwrites. service_role only.';
comment on function public.manager_publish_payroll_bn_shift_week(text, date) is
  'Manager-authorised publish, identical shared body to publish_payroll_bn_shift_week. service_role only.';
comment on function public.manager_decide_payroll_bn_shift_request(text, uuid, boolean, text) is
  'Manager-authorised request decision with the published today/past lock. service_role only.';
comment on function public.manager_decide_payroll_bn_day_off(text, text, boolean, text) is
  'Approve/reject a fixed day off. Approve turns only future empty/employee cells into off. service_role only.';
