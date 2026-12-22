#!/usr/bin/env bash
# Only a disposable, socket-local database. No production credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
base="$(mktemp -d /tmp/source-shared.XXXXXX)"
trap 'if [ -e "$base/pg/postmaster.pid" ]; then pg_ctl -D "$base/pg" -m fast -w stop >/dev/null; fi; rm -rf -- "$base"' EXIT
export LC_ALL=C
initdb -D "$base/pg" -U fixture --no-locale --encoding=UTF8 --auth=trust >"$base/log"
pg_ctl -D "$base/pg" -l "$base/log" -o "-c listen_addresses='' -c unix_socket_directories=$base" -w start >/dev/null
run_query() { PGOPTIONS='-c client_min_messages=warning' psql -X -h "$base" -U fixture --set=ON_ERROR_STOP=1 --quiet postgres "$@"; }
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
run_query -f integration/shared-forms.sql
run_query -f integration/shared-source.sql
node --import tsx integration/shared-editor.mjs "$base"
node --import tsx integration/shared-forms.mjs "$base"
