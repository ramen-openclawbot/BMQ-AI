#!/usr/bin/env bash
# Rollback-only live verification for the delivery tasks (Giao hàng) migration.
#
# Concatenates:
#   begin;
#   <the delivery_tasks migration>
#   <the driver_note migration>
#   <the standing/extra-stops migration>
#   <the delivery search unaccent migration>
#   <the delivery-excluded destination migration>
#   <the delivery task transfers migration>
#   <body-only supabase/tests/delivery_tasks_dryrun.sql>
#   <body-only supabase/tests/delivery_standing_extra_stops_dryrun.sql>
#   <body-only supabase/tests/delivery_destination_excluded_dryrun.sql>
#   <body-only supabase/tests/delivery_task_transfers_dryrun.sql>
#   rollback;
# The kiosk dispatch migration (20261204170000) is already applied live and is
# deliberately not replayed: its ALTER TABLE / trigger DDL would hold strong
# locks on delivery_tasks and dealer_order_notifications for the whole check.
# into one temporary SQL file and runs it through the linked Supabase project.
# Every object is created inside a transaction that is always rolled back. After
# the rollback it asserts that no new table/column/cron/bucket remains, that
# mini_crm_customers is byte-identical and that the payroll-month opener still
# has its live definition.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261125170000_delivery_tasks.sql"
MIGRATION_NOTE="$ROOT/supabase/migrations/20261127120000_delivery_task_driver_note.sql"
MIGRATION_STANDING="$ROOT/supabase/migrations/20261202150000_delivery_standing_and_extra_stops.sql"
MIGRATION_SEARCH="$ROOT/supabase/migrations/20261203090000_delivery_search_unaccent.sql"
MIGRATION_EXCLUDED="$ROOT/supabase/migrations/20261204150000_delivery_destination_excluded.sql"
MIGRATION_TRANSFER="$ROOT/supabase/migrations/20261205090000_delivery_task_transfers.sql"
CHECK="$ROOT/supabase/tests/delivery_tasks_dryrun.sql"
CHECK_STANDING="$ROOT/supabase/tests/delivery_standing_extra_stops_dryrun.sql"
CHECK_EXCLUDED="$ROOT/supabase/tests/delivery_destination_excluded_dryrun.sql"
CHECK_TRANSFER="$ROOT/supabase/tests/delivery_task_transfers_dryrun.sql"
PROJECT_REF="cxntbdvfsikwmitapony"

for file in "$MIGRATION" "$MIGRATION_NOTE" "$MIGRATION_STANDING" "$MIGRATION_SEARCH" \
  "$MIGRATION_EXCLUDED" "$MIGRATION_TRANSFER" "$CHECK" "$CHECK_STANDING" \
  "$CHECK_EXCLUDED" "$CHECK_TRANSFER"; do
  if [[ ! -f "$file" ]]; then
    echo "ERROR: missing $file" >&2
    exit 1
  fi
done

for file in "$MIGRATION" "$MIGRATION_STANDING" "$MIGRATION_SEARCH" "$MIGRATION_EXCLUDED" \
  "$MIGRATION_TRANSFER" "$CHECK" "$CHECK_STANDING" "$CHECK_EXCLUDED" \
  "$CHECK_TRANSFER"; do
  if grep -Eq '^[[:space:]]*(begin|commit|rollback)[[:space:]]*;' "$file"; then
    echo "ERROR: $file must not contain BEGIN/COMMIT/ROLLBACK" >&2
    exit 1
  fi
done

TMP_FILE="$(mktemp "${TMPDIR:-/tmp}/delivery_tasks.XXXXXX.sql")"
cleanup() {
  rm -f "$TMP_FILE"
}
trap cleanup EXIT

{
  printf '%s\n' 'begin;'
  cat "$MIGRATION"
  echo
  cat "$MIGRATION_NOTE"
  printf '\n'
  cat "$MIGRATION_STANDING"
  printf '\n'
  cat "$MIGRATION_SEARCH"
  printf '\n'
  cat "$MIGRATION_EXCLUDED"
  printf '\n'
  cat "$MIGRATION_TRANSFER"
  printf '\n'
  cat "$CHECK"
  printf '\n'
  cat "$CHECK_STANDING"
  printf '\n'
  cat "$CHECK_EXCLUDED"
  printf '\n'
  cat "$CHECK_TRANSFER"
  printf '\n%s\n' 'rollback;'
} > "$TMP_FILE"

cd "$ROOT"

state_query=$(cat <<'SQL'
select
  coalesce(to_regclass('public.delivery_driver_settings')::text, '') as driver_settings_table,
  coalesce(to_regclass('public.delivery_driver_setting_history')::text, '') as setting_history_table,
  coalesce(to_regclass('public.delivery_destination_assignments')::text, '') as assignments_table,
  coalesce(to_regclass('public.delivery_tasks')::text, '') as tasks_table,
  coalesce(to_regclass('public.delivery_extra_stops')::text, '') as extra_stops_table,
  coalesce(to_regclass('public.payroll_bn_delivery_extras')::text, '') as extras_table,
  coalesce(to_regclass('public.delivery_task_transfers')::text, '') as transfers_table,
  (
    select count(*)
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'delivery_destination_assignments'
      and column_name = 'weekdays'
  ) as weekdays_column,
  (
    select count(*)
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'delivery_destination_assignments'
      and column_name = 'delivery_excluded'
  ) as delivery_excluded_column,
  (
    select count(*)
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'payroll_bn_period_employees'
      and column_name = 'delivery_unit_base'
  ) as delivery_unit_base_column,
  coalesce(md5(pg_get_functiondef(
    'public.payroll_bn_open_period_internal(date,uuid)'::regprocedure
  )), '') as open_period_internal_hash,
  coalesce(md5(pg_get_functiondef(
    'public.payroll_bn_open_period(date)'::regprocedure
  )), '') as open_period_hash,
  (
    select count(*)
    from cron.job
    where jobname in (
      'delivery-tasks-generate-daily',
      'delivery-tasks-refresh',
      'delivery-proofs-retention-daily'
    )
  ) as delivery_cron_jobs,
  coalesce((select id from storage.buckets where id = 'delivery-proofs'), '') as proof_bucket,
  (
    select count(*)
    from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'delivery_proofs_select'
  ) as proof_policy,
  (
    select count(*)
    from pg_proc
    where proname in (
      'generate_delivery_tasks',
      'upsert_delivery_assignment',
      'upsert_delivery_driver_setting',
      'list_delivery_tasks',
      'list_delivery_assignments',
      'delivery_units_by_day',
      'reopen_delivery_task',
      'complete_delivery_task',
      'payroll_bn_guard_delivery_extra',
      'payroll_bn_is_delivery_employee',
      'payroll_bn_set_delivery_extra_author',
      'upsert_delivery_assignment_v2',
      'add_delivery_extra_stop',
      'cancel_delivery_extra_stop',
      'list_delivery_extra_stops',
      'search_delivery_destinations',
      'delivery_extra_stops_guard_employee',
      'set_delivery_destination_excluded',
      'delivery_employee_display_name',
      'request_delivery_transfer',
      'respond_delivery_transfer',
      'cancel_delivery_transfer',
      'list_my_delivery_transfers',
      'list_delivery_transfers'
    )
  ) as delivery_functions,
  (select count(*) from public.mini_crm_customers) as customer_count,
  coalesce((
    select md5(string_agg(md5(c::text), '' order by c.id))
    from public.mini_crm_customers c
  ), '') as customer_hash
SQL
)

database_state() {
  DO_NOT_TRACK=1 supabase db query \
    --linked \
    --project-ref "$PROJECT_REF" \
    --output-format json \
    "$state_query" \
    | python3 -c 'import json,sys; data=json.load(sys.stdin); print(json.dumps(data[0], sort_keys=True))'
}

STATE_BEFORE="$(database_state)"

echo "Running rollback-only delivery tasks verification on project $PROJECT_REF..."
set +e
DO_NOT_TRACK=1 supabase db query \
  --linked \
  --project-ref "$PROJECT_REF" \
  -f "$TMP_FILE"
QUERY_STATUS=$?
set -e

STATE_AFTER="$(database_state)"

if [[ "$STATE_BEFORE" != "$STATE_AFTER" ]]; then
  echo "ERROR: database objects or rows changed after rollback" >&2
  echo "before: $STATE_BEFORE" >&2
  echo "after:  $STATE_AFTER" >&2
  exit 1
fi

if [[ "$QUERY_STATUS" -ne 0 ]]; then
  echo "ERROR: rollback-only verification failed (exit $QUERY_STATUS); no changes remain." >&2
  exit "$QUERY_STATUS"
fi

echo "Rollback verified: no delivery table/column/cron/bucket/policy remains; mini_crm_customers, delivery transfers and payroll_bn_open_period_internal are unchanged."
