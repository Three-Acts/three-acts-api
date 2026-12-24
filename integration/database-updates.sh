#!/usr/bin/env bash
# Runs scripts/update-database.mjs against a disposable database, as the kind of
# role Supabase gives: no superuser. No production credentials.
set -euo pipefail
# Keep GitHub's masking commands out of captured test output and fixture
# migrations out of the job summary. The deployment runs in a separate job.
unset GITHUB_ACTIONS GITHUB_STEP_SUMMARY
cd "$(dirname "$0")/.."
base="$(mktemp -d /tmp/source-updates.XXXXXX)"
trap 'if [ -e "$base/pg/postmaster.pid" ]; then pg_ctl -D "$base/pg" -m fast -w stop >/dev/null; fi; rm -rf -- "$base"' EXIT
export LC_ALL=C
port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
password='p@ss:w/rd#1?%'
printf 'local all all trust\nhost all all 127.0.0.1/32 scram-sha-256\n' >"$base/hba"
initdb -D "$base/pg" -U fixture --no-locale --encoding=UTF8 --auth=trust >"$base/log"
cp "$base/hba" "$base/pg/pg_hba.conf"
pg_ctl -D "$base/pg" -l "$base/log" -o "-c listen_addresses=127.0.0.1 -c port=$port -c unix_socket_directories=$base" -w start >/dev/null
admin() { local database="$1"; shift; PGOPTIONS='-c client_min_messages=warning' psql -X -h "$base" -p "$port" -U fixture --set=ON_ERROR_STOP=1 --quiet -At "$database" "$@"; }
admin postgres <<SQL
create role service_role bypassrls;
create role anon;
create role authenticated;
create role postgres login nosuperuser createdb createrole bypassrls password '$password';
grant anon, authenticated, service_role to postgres;
SQL
as_owner() { local database="$1"; shift; PGPASSWORD="$password" PGOPTIONS='-c client_min_messages=warning' psql -X -h 127.0.0.1 -p "$port" -U postgres --set=ON_ERROR_STOP=1 --quiet -At "$database" "$@"; }
update() { local database="$1"; shift; SUPABASE_DB_URL="postgresql://postgres:$password@127.0.0.1:$port/$database?sslmode=disable" node scripts/update-database.mjs "$@"; }
new_agency() { admin postgres -c "create database $1 owner postgres"; as_owner "$1" -f schema/agency/agency-documents.sql -f integration/shared-fixture.sql; }
# Everything but the record of what ran, which differs by design.
structure() { PGPASSWORD="$password" pg_dump --schema-only --exclude-schema=source_updates -h 127.0.0.1 -p "$port" -U postgres "$1" | grep -vE '^\\(un)?restrict'; }
fails() { local expected="$1"; shift; if "$@" >"$base/out" 2>&1; then echo "Expected a refusal: $expected"; exit 1; fi; grep -qF "$expected" "$base/out" || { cat "$base/out"; exit 1; }; }
lacks() { if grep -qF "$1" "$base/out"; then echo "The log shows: $1"; exit 1; fi; }
passed() { printf 'Passed %s\n' "$1"; }

# A new database gets every file. A second run has nothing to do.
new_agency fresh
update fresh --plan >"$base/plan"
[ "$(grep -c 'will run' "$base/plan")" -eq "$(ls schema/shared/[0-9]*.sql | wc -l)" ]
[ "$(as_owner fresh -c "select to_regnamespace('source_updates') is null and to_regnamespace('source_private') is null")" = t ]
update fresh >/dev/null
[ "$(update fresh)" = 'The database is up to date. Nothing to run.' ]
[ "$(as_owner fresh -c 'select public.source_schema_guard()')" = 8 ]
structure fresh >"$base/fresh"
passed 'a new database, and a second run that changes nothing'

# Files somebody ran by hand are found and kept, whichever was the last.
for last in 004 006 008 014; do
  new_agency "by_hand_$last"
  for file in schema/shared/[0-9]*.sql; do
    name="$(basename "$file")"
    [[ "${name%%_*}" > "$last" ]] || as_owner "by_hand_$last" -f "$file" >/dev/null
  done
  before="$(as_owner "by_hand_$last" -c 'select md5(string_agg(s::text,chr(10) order by workspace,slug)) from source_private.sites s')"
  update "by_hand_$last" >"$base/out"
  grep -q '001_source.sql was already in the database' "$base/out"
  [ "$before" = "$(as_owner "by_hand_$last" -c 'select md5(string_agg(s::text,chr(10) order by workspace,slug)) from source_private.sites s')" ]
  structure "by_hand_$last" | diff "$base/fresh" -
  [ "$(update "by_hand_$last")" = 'The database is up to date. Nothing to run.' ]
done
passed 'databases set up by hand as far as 004, 006, 008 and 014'

# The wrong project is refused before anything changes.
admin postgres -c 'create database another owner postgres'
fails "This isn't the API's database" update another
[ "$(as_owner another -c "select count(*) from pg_namespace where nspname like 'source%'")" = 0 ]
passed 'a database that is not the API'"'"'s'

# A file that fails halfway leaves nothing behind, and runs once it is right.
mkdir "$base/files"; cp schema/shared/[0-9]*.sql "$base/files"
printf 'begin;\ncreate table source_private.halfway (id text);\ninsert into source_private.halfway values(%s);\nselect 1/0;\ncommit;\n' "'kept secret'" >"$base/files/909_next.sql"
fails '909_next.sql failed and was undone. line 4: ' update fresh "$base/files"
lacks 'kept secret'
[ "$(as_owner fresh -c "select to_regclass('source_private.halfway') is null and not exists (select from source_updates.files where name='909_next.sql')")" = t ]
printf 'begin;\ncreate table source_private.halfway (id text);\ncommit;\n' >"$base/files/909_next.sql"
[ "$(update fresh "$base/files")" = '909_next.sql ran.' ]
passed 'a failing file that is undone, then corrected'

# A SQL-standard function body ends in "end" without ending the file's transaction.
mkdir "$base/atomic"; cp "$base/files/"*.sql "$base/atomic"
printf 'begin;\ncreate function source_private.one() returns int language sql begin atomic\n  select 1;\nend;\ncommit;\n' >"$base/atomic/910_atomic.sql"
new_agency atomic
update atomic "$base/atomic" >/dev/null
[ "$(as_owner atomic -c 'select source_private.one()')" = 1 ]
passed 'a begin atomic function body'

# An older copy of the code never removes or repeats what a newer one added.
[ "$(update fresh)" = 'The database is up to date. Nothing to run.' ]

# A file that already ran can't change. The generated shop file can.
printf 'begin;\ncreate table source_private.other (id text);\ncommit;\n' >"$base/files/909_next.sql"
fails '909_next.sql changed after it ran' update fresh "$base/files"
[ "$(as_owner fresh -c "select to_regclass('source_private.other') is null")" = t ]
printf 'begin;\ncreate table source_private.halfway (id text);\ncommit;\n' >"$base/files/909_next.sql"
sed -i.bak '1s/^/-- Generated again.\n/' "$base/files/007_shop_template.sql"; rm "$base/files/007_shop_template.sql.bak"
[ "$(update fresh "$base/files")" = '007_shop_template.sql ran.' ]
passed 'a changed file that is refused, and a new shop template'

# A renamed file is not run a second time, and COMMIT inside a file is refused.
mv "$base/files/909_next.sql" "$base/files/911_renamed.sql"
fails '911_renamed.sql is the same as 909_next.sql' update fresh "$base/files"
mv "$base/files/911_renamed.sql" "$base/files/909_next.sql"
printf 'begin;\ncreate table source_private.partly (id text);\nCOMMIT;\nselect 1/0;\ncommit;\n' >"$base/files/912_partly.sql"
fails '912_partly.sql must start with' update fresh "$base/files"
[ "$(as_owner fresh -c "select to_regclass('source_private.partly') is null")" = t ]
rm "$base/files/912_partly.sql"
passed 'a renamed file and an early commit'

# A file that psql leaves early, or carries on past an error, is never reported as run.
for early in '\q' $'\\set ON_ERROR_STOP off\nselect 1/0;'; do
  printf 'begin;\ncreate table source_private.early (id text);\n%s\nselect 1;\ncommit;\n' "$early" >"$base/files/912_early.sql"
  fails '912_early.sql did not run to the end' update fresh "$base/files"
  lacks '912_early.sql ran.'
  [ "$(as_owner fresh -c "select to_regclass('source_private.early') is null and not exists (select from source_updates.files where name='912_early.sql')")" = t ]
done
rm "$base/files/912_early.sql"
passed 'a file that stops early'

# Two runs at once apply a data file once, and the second says so.
for database in fresh by_hand_008; do
  as_owner "$database" -c 'create table source_private.twice (id int)' >/dev/null
  rm -rf "$base/two"; mkdir "$base/two"; cp schema/shared/[0-9]*.sql "$base/two"
  [ "$database" != fresh ] || cp "$base/files/007_shop_template.sql" "$base/files/909_next.sql" "$base/two"
  printf 'begin;\ninsert into source_private.twice values (1);\nselect pg_sleep(3);\ncommit;\n' >"$base/two/913_data.sql"
  update "$database" "$base/two" >"$base/first" 2>&1 &
  first=$!
  sleep 1
  update "$database" "$base/two" >"$base/out" 2>&1
  wait "$first"
  [ "$(as_owner "$database" -c 'select count(*) from source_private.twice')" = 1 ]
  grep -q '913_data.sql ran.' "$base/first"
  grep -q '913_data.sql was already run by another update. Nothing to do.' "$base/out"
done
passed 'two runs at the same time'

# The first ever run, twice at once.
new_agency together
update together >"$base/first" 2>&1 &
first=$!
update together >"$base/out" 2>&1 || { cat "$base/out"; exit 1; }
wait "$first" || { cat "$base/first"; exit 1; }
structure together | diff "$base/fresh" -
passed 'two first runs at the same time'

# A lock held by a customer's request only delays the update.
printf 'begin;\nset local lock_timeout='"'"'300ms'"'"';\nalter table source_private.halfway add column more text;\ncommit;\n' >"$base/files/910_locked.sql"
as_owner fresh -c 'begin' -c 'lock table source_private.halfway' -c 'select pg_sleep(3)' -c 'commit' >/dev/null &
holder=$!
sleep 1
update fresh "$base/files" >"$base/out"
wait "$holder"
grep -q '910_locked.sql had to wait' "$base/out" && grep -q '910_locked.sql ran.' "$base/out"
passed 'an update that waits for a lock'

# The password and the address never reach the log.
fails 'The database could not be read' env SUPABASE_DB_URL="postgresql://postgres:wrong-password@127.0.0.1:$port/fresh?sslmode=disable" node scripts/update-database.mjs --plan
lacks 'wrong-password'
passed 'a wrong password'
