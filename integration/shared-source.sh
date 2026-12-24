#!/usr/bin/env bash
# Only a disposable, socket-local database. No production credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
base="$(mktemp -d /tmp/source-shared.XXXXXX)"
trap 'if [ -e "$base/pg/postmaster.pid" ]; then pg_ctl -D "$base/pg" -m fast -w stop >/dev/null; fi; rm -rf -- "$base"' EXIT
export LC_ALL=C
initdb -D "$base/pg" -U fixture --no-locale --encoding=UTF8 --auth=trust >"$base/log"
pg_ctl -D "$base/pg" -l "$base/log" -o "-c listen_addresses='' -c unix_socket_directories=$base" -w start >/dev/null
run_on() { local database="$1"; shift; PGOPTIONS='-c client_min_messages=warning' psql -X -h "$base" -U fixture --set=ON_ERROR_STOP=1 --quiet "$database" "$@"; }
run_query() { run_on postgres "$@"; }
run_query <<'SQL'
create role service_role bypassrls;
create role anon;
create role authenticated;
SQL
run_query -f schema/agency/agency-documents.sql
run_query -f schema/migrations/20261212091000_request_limits.sql
run_query -f integration/shared-fixture.sql
run_query -f schema/shared/001_source.sql
run_query -f schema/shared/002_directory_writes.sql
run_query -f schema/shared/003_history_and_schema.sql
run_query -f schema/shared/004_staging.sql
run_query -f schema/shared/005_forms.sql
run_query -f schema/shared/006_shops.sql
run_query -f schema/shared/007_shop_template.sql >/dev/null
# The second time changes nothing.
for _ in first second; do run_query -f schema/shared/008_dashboard.sql; done
run_query -f schema/shared/009_content_capacity.sql
run_query -f schema/shared/010_member_access.sql
run_query -f schema/shared/011_member_events.sql
run_query -f schema/shared/012_site_automation.sql
run_query -f schema/shared/013_live_data.sql
run_query -f schema/shared/014_site_services.sql
run_query -f integration/content-capacity.sql
run_query -f integration/member-access.sql
run_query -f integration/member-events.sql
run_query -f integration/site-automation.sql
run_query -f integration/site-services.sql
run_query -c 'create database live template postgres'
node --import tsx integration/live-data.mjs "$base" live
# Concurrent sessions. They add template steps, so they use a copy.
run_query -c 'create database races template postgres'
node integration/shared-races.mjs "$base" races
run_query -c 'create database writers template postgres'
run_query -f integration/shared-forms.sql
run_query -f integration/shared-dashboard.sql
run_query -f integration/shared-source.sql
run_query -f integration/shared-shops.sql
# Applying the template again is the whole upgrade: it changes no shop that is
# up to date, and replaces the function that decides what the API may call.
run_query -c "create or replace function public.source_shop(ws text, website text, actor_id text, session_nonce text,
  operation text, input jsonb) returns jsonb language sql as 'select null::jsonb'"
run_query -f schema/shared/007_shop_template.sql >/dev/null
[ "$(run_query -At -c "select prosecdef and prosrc like '%finance_close_checkout%' from pg_proc where oid='public.source_shop(text,text,text,text,text,jsonb)'::regprocedure")" = t ]

# Each shop must match a dedicated site's own database, object for object.
run_query -c 'create database dedicated'
run_on dedicated <<'SQL'
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;
SQL
for migration in schema/migrations/*.sql; do run_on dedicated -f "$migration"; done
run_on dedicated -At -v schema=public -f integration/schema-objects.sql >"$base/dedicated"
[ "$(grep -c '^trigger ' "$base/dedicated")" -gt 50 ]
shops="$(run_query -At -c 'select schema_name from source_private.shops order by 1')"
[ "$(printf '%s\n' "$shops" | wc -l)" -eq 2 ]
for shop in $shops; do
  run_query -At -v schema="$shop" -f integration/schema-objects.sql >"$base/shop"
  diff "$base/dedicated" "$base/shop"
done
printf 'Passed comparison of %s objects and grants with a dedicated site\n' "$(grep -cE '^(relation|column|constraint|index|trigger|policy|rule|function|type|grant|comment) ' "$base/dedicated")"

node --import tsx integration/shared-editor.mjs "$base"
node --import tsx integration/shared-writers.mjs "$base" writers
node --import tsx integration/shared-forms.mjs "$base"
node --import tsx integration/shared-shops.mjs "$base"
