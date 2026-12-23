#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
for executable in initdb pg_ctl psql npm; do
  command -v "$executable" >/dev/null || { printf 'Install %s first.\n' "$executable" >&2; exit 1; }
done

# Keep the Unix socket path below PostgreSQL's length limit even on macOS.
scratch="$(mktemp -d /tmp/three-acts-pg.XXXXXX)"
data="$scratch/data"
pg() {
  env -i PATH="$PATH" LC_ALL=C PGOPTIONS="-c client_min_messages=warning" "$@"
}
cleanup() {
  if [[ -f "$data/postmaster.pid" ]]; then
    if ! pg pg_ctl -D "$data" -m fast -w stop >/dev/null; then
      printf 'Could not stop the disposable cluster at %s.\n' "$data" >&2
      return 1
    fi
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

pg initdb --pgdata="$data" --username=three_acts_fixture --auth=trust --no-locale --encoding=UTF8 >"$scratch/initdb.log"
if ! pg pg_ctl -D "$data" -l "$scratch/server.log" -o "-c listen_addresses='' -c unix_socket_directories=$scratch" -w start >/dev/null; then
  cat "$scratch/server.log" >&2
  exit 1
fi

db() {
  local database="$1"
  shift
  pg psql -X --no-password --host="$scratch" --port=5432 --username=three_acts_fixture --dbname="$database" \
    --set=ON_ERROR_STOP=1 --quiet "$@"
}

db postgres <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
create role outside_client;
create database fixture_courses;
create database fixture_events;
SQL

cat >"$scratch/courses.json" <<'JSON'
[
  {"id":"custom-lessons","label":"Lessons","fields":[
    {"key":"course","label":"Course","type":"reference","collectionId":"custom-courses","required":true},
    {"key":"relatedCourses","label":"Related courses","type":"reference","collectionId":"custom-courses","cardinality":"multiple"}
  ]},
  {"id":"custom-courses","label":"Courses","fields":[
    {"key":"summary","label":"Summary","type":"textarea","format":"rich-text","required":true},
    {"key":"durationMinutes","label":"Duration","type":"number"}
  ]}
]
JSON
cat >"$scratch/events.json" <<'JSON'
[{"id":"custom-courses","label":"Course events","fields":[
  {"key":"venue","label":"Venue","type":"text"},
  {"key":"remote","label":"Remote","type":"boolean"}
]}]
JSON

for site in courses events; do
  database="fixture_$site"
  # Model the older Supabase defaults. The generated SQL must revoke client
  # grants even when those grants were inherited at table/function creation.
  db "$database" <<'SQL'
alter default privileges in schema public grant select, insert, update, delete on tables to anon, authenticated;
alter default privileges in schema public grant execute on functions to anon, authenticated;
SQL
  for migration in schema/migrations/*.sql; do
    if [[ "$site" == courses && "$migration" == */20261106185716_published-snapshots.sql ]]; then
      db "$database" <<'SQL'
insert into public.articles (title, slug, publish_status) values
  ('Original live', 'snapshot-fixture-live', 'published'),
  ('Private draft', 'snapshot-fixture-draft', 'draft');
SQL
    fi
    db "$database" --file="$migration"
  done

  # A clean schema diff only compares the registry and snapshot. Check the
  # actual migrated tables too, before applying any site-specific extensions.
  db "$database" --set=registry="$(cat schema/snapshot.json)" <<'SQL'
create temporary table registry_mismatches as
  select t.key as relation, c.key as field, c.value->>'type' as expected, a.udt_name as actual
  from jsonb_each(:'registry'::jsonb->'tables') t
  cross join lateral jsonb_each(t.value->'columns') c
  left join information_schema.columns a
    on a.table_schema = 'public' and a.table_name = t.key and a.column_name = c.key
  where a.udt_name is distinct from
    (case c.value->>'type' when 'boolean' then 'bool' else c.value->>'type' end);
table registry_mismatches;
do $$
begin
  if exists (select from registry_mismatches) then
    raise exception 'Shared migrations do not match the CMS registry';
  end if;
end $$;
SQL

  npm --silent run schema:extensions -- "$scratch/$site.json" >"$scratch/$site.sql"
  db "$database" --file="$scratch/$site.sql"
  db "$database" --file="$scratch/$site.sql"
  printf 'Applied shared migrations and reran generated extension for %s.\n' "$site"

  db "$database" <<'SQL'
do $$
begin
  if not (select relrowsecurity from pg_class where oid = 'public.cms_extra_courses'::regclass) then
    raise exception 'Extension table does not have row-level security';
  end if;
  if (select prosecdef from pg_proc where oid = 'public.cms_publish_cms_extra_courses()'::regprocedure) then
    raise exception 'Publication must use invoker permissions';
  end if;
end $$;
SQL

  for role in anon authenticated outside_client; do
    db "$database" --set=caller="$role" <<'SQL'
set role :"caller";
do $$
begin
  begin
    perform published_data from public.cms_extra_courses;
    raise exception 'Role % could read extension data directly', current_user;
  exception when insufficient_privilege then
    null;
  end;
  begin
    insert into public.cms_extra_courses (title, slug) values ('Unauthorised write', 'blocked');
    raise exception 'Role % could insert extension data directly', current_user;
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.cms_publish_cms_extra_courses();
    raise exception 'Role % could call publication RPC', current_user;
  exception when insufficient_privilege then
    null;
  end;
end $$;
SQL
  done
  printf 'Confirmed RLS and denied direct reads, writes and publication for anon, authenticated, and PUBLIC-only roles.\n'
done

db fixture_courses --file=schema/verify-published-snapshots.sql
printf 'Verified built-in snapshot migration against pre-migration live and draft rows.\n'

db fixture_courses <<'SQL'
set role service_role;
insert into public.cms_extra_courses (title, slug, summary, duration_minutes, publish_status) values
  ('First course', 'intro', 'First snapshot', 45, 'queued_to_publish'),
  ('Unqueued draft', 'draft', 'Never public', 30, 'draft');

do $$
declare
  course_id text;
  draft_id text;
  related_courses_json text;
begin
  if public.cms_publish_cms_extra_courses() <> 1 then
    raise exception 'Expected one queued course to publish';
  end if;
  if (select published_data from public.cms_extra_courses where slug = 'intro') is distinct from
     '{"title":"First course","slug":"intro","summary":"First snapshot","durationMinutes":45}'::jsonb then
    raise exception 'Published course snapshot does not match the generated schema';
  end if;
  if (select published_data from public.cms_extra_courses where slug = 'draft') is not null then
    raise exception 'Unqueued draft became public';
  end if;
  update public.cms_extra_courses set summary = 'Draft revision', publish_status = 'draft' where slug = 'intro';
  if (select published_data->>'summary' from public.cms_extra_courses where slug = 'intro') is distinct from 'First snapshot' then
    raise exception 'Working edit changed the published snapshot';
  end if;
  if public.cms_publish_cms_extra_courses() <> 0 then
    raise exception 'Draft was promoted without being queued';
  end if;
  update public.cms_extra_courses set publish_status = 'queued_to_publish' where slug = 'intro';
  if public.cms_publish_cms_extra_courses() <> 1 then
    raise exception 'Expected one queued revision to publish';
  end if;
  if (select published_data->>'summary' from public.cms_extra_courses where slug = 'intro') is distinct from 'Draft revision' then
    raise exception 'Queued revision did not become the live snapshot';
  end if;
  begin
    insert into public.cms_extra_courses (title, slug) values ('Duplicate slug', 'intro');
    raise exception 'Duplicate non-empty slug was accepted';
  exception when unique_violation then
    null;
  end;

  select id::text into strict course_id from public.cms_extra_courses where slug = 'intro';
  select id::text into strict draft_id from public.cms_extra_courses where slug = 'draft';
  related_courses_json := jsonb_build_array(draft_id, course_id)::text;
  insert into public.cms_extra_lessons (title, slug, course, related_courses, publish_status)
  values ('Introduction', 'first-lesson', course_id, related_courses_json, 'queued_to_publish');
  if public.cms_publish_cms_extra_lessons() <> 1 then
    raise exception 'Expected one lesson with references to publish';
  end if;
  if (select published_data from public.cms_extra_lessons where slug = 'first-lesson') is distinct from
     jsonb_build_object('title', 'Introduction', 'slug', 'first-lesson', 'course', course_id, 'relatedCourses', related_courses_json) then
    raise exception 'Published lesson did not preserve the single and ordered references';
  end if;
  update public.cms_extra_lessons set related_courses = jsonb_build_array(course_id, draft_id)::text, publish_status = 'draft'
    where slug = 'first-lesson';
  if (select published_data->>'relatedCourses' from public.cms_extra_lessons where slug = 'first-lesson')
    is distinct from related_courses_json then
    raise exception 'Working edit changed the published relationship order';
  end if;
  begin
    update public.cms_extra_lessons set course = gen_random_uuid()::text where slug = 'first-lesson';
    raise exception 'A missing course was accepted';
  exception when sqlstate 'PT409' then
    null;
  end;
  begin
    update public.cms_extra_lessons set related_courses = '[]' where slug = 'first-lesson';
    delete from public.cms_extra_courses where id = draft_id::uuid;
    raise exception 'A course still used by a published lesson was removed';
  exception when sqlstate 'PT409' then
    null;
  end;
end $$;
SQL
printf 'Verified service-role publication, unchanged live snapshots on draft edits, slug uniqueness, and ordered relationships.\n'

db fixture_events <<'SQL'
set role service_role;
do $$
begin
  if exists (select from public.cms_extra_courses) then
    raise exception 'The second site contains rows from the first site';
  end if;
  insert into public.cms_extra_courses (title, slug, venue, remote, publish_status)
  values ('First event', 'intro', 'Online', true, 'queued_to_publish');
  if public.cms_publish_cms_extra_courses() <> 1 then
    raise exception 'Expected one queued event to publish';
  end if;
  if (select published_data from public.cms_extra_courses where slug = 'intro') is distinct from
     '{"title":"First event","slug":"intro","venue":"Online","remote":true}'::jsonb then
    raise exception 'The second site did not publish its own field shape';
  end if;
end $$;
SQL
printf 'Verified that a second site can publish the same collection ID and slug with independent rows and fields.\n'

# Finance shares this temporary site database and its service-role grants.
db fixture_courses --file=integration/sellable-products.sql
db fixture_courses --file=src/services/shop/product-selection.test.sql
db fixture_courses --file=integration/finance-postgres.sql
db fixture_courses --file=integration/finance-refunds.sql
db fixture_courses --file=integration/test-payments.sql
db fixture_courses --file=integration/late-payments.sql
db fixture_courses --file=integration/simulated-checkout.sql
db fixture_courses --file=integration/checkout-preference-postgres.sql
db fixture_courses --file=integration/saved-carts.sql
db fixture_courses --file=integration/record-versions.sql
printf 'Verified version history, rollback, permissions and protected fields.\n'
db fixture_courses --file=integration/article-publication-time.sql
printf 'Verified article publication times across drafts and full and selected publication.\n'
db fixture_courses --file=integration/atomic-publish.sql
db fixture_courses --file=src/services/finance/recovery.test.sql
printf 'Verified payment recovery leases and retry isolation.\n'
source integration/finance-races.sh
db fixture_courses --file=integration/platform-safeguards.sql
db fixture_courses --file=integration/scheduled-publish.sql
printf 'Verified scheduling access, reservations, cancellation, atomic claims and timeouts.\n'
