-- Run against fixture_courses after the shared and custom schema tests.
begin;
do $$
declare
  caller text;
begin
  foreach caller in array array['anon', 'authenticated', 'outside_client'] loop
    if has_function_privilege(caller, 'public.cms_publish_reviewed(jsonb)', 'execute') or
       has_function_privilege(caller, 'public.cms_track_withdrawal()', 'execute') or
       has_table_privilege(caller, 'public.cms_publication', 'select,insert,update,delete') then
      raise exception 'Unexpected publication permissions for %', caller;
    end if;
  end loop;
end $$;

-- Force a failure in the second promotion after the first has run.
create function pg_temp.reject_course() returns trigger language plpgsql as $$
begin
  if new.publish_status = 'published' then raise sqlstate 'P9010' using message = 'Forced rollback'; end if;
  return new;
end;
$$;
create trigger fail_promotion before update on public.cms_extra_courses for each row execute function pg_temp.reject_course();

set local role service_role;
insert into public.articles(title,slug,publish_status) values ('Article', 'reviewed-article', 'queued_to_publish');
insert into public.cms_extra_courses(title,slug,summary,publish_status) values ('Course','reviewed-course','Summary','queued_to_publish');

create temporary view reviewed_queue as select jsonb_build_object(
  'articles', (select jsonb_agg(jsonb_build_object('id',id,'modifiedAt',updated_at)) from public.articles where publish_status = 'queued_to_publish'),
  'cms_extra_courses', (select jsonb_agg(jsonb_build_object('id',id,'modifiedAt',updated_at)) from public.cms_extra_courses where publish_status = 'queued_to_publish')
) as queues;
do $$
declare
  queue jsonb := (select queues from reviewed_queue);
  initial uuid := (select revision from public.cms_publication);
begin
  begin
    perform public.cms_publish_reviewed('{"orders":[]}'::jsonb);
    raise exception 'Operational collection accepted';
  exception when sqlstate 'PT400' then null;
  end;
  begin
    perform public.cms_publish_reviewed(jsonb_set(queue, '{cms_extra_courses,0,modifiedAt}', '"2000-01-01T00:00:00Z"'));
    raise exception 'Stale modification time accepted';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.cms_publish_reviewed_at(queue, gen_random_uuid());
    raise exception 'Stale dependency revision accepted';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.cms_publish_reviewed_at(jsonb_set(queue, '{articles}', '[]'), initial);
    raise exception 'Newly queued article accepted';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.cms_publish_reviewed(queue);
    raise exception 'Expected second promotion to fail';
  exception when sqlstate 'P9010' then null;
  end;
  if (select revision from public.cms_publication) is distinct from initial or
     (select published_data from public.articles where slug = 'reviewed-article') is not null then
    raise exception 'Failed batch partially published';
  end if;
end $$;
reset role;
drop trigger fail_promotion on public.cms_extra_courses;
set local role service_role;
do $$
declare
  queue jsonb := (select queues from reviewed_queue);
  initial uuid := (select revision from public.cms_publication);
  result jsonb := public.cms_publish_reviewed_at(queue, (select revision from public.cms_publication));
begin
  if (result->>'published')::int <> 2 or (result->>'revision')::uuid = initial or
     (result->>'revision')::uuid is distinct from (select revision from public.cms_publication) or
     (select published_data->>'title' from public.articles where slug = 'reviewed-article') is distinct from 'Article' or
     (select published_data->>'title' from public.cms_extra_courses where slug = 'reviewed-course') is distinct from 'Course' then
    raise exception 'Expected both promotions and one new revision';
  end if;
  begin
    perform public.cms_publish_reviewed(queue);
    raise exception 'Consumed review unexpectedly replayed';
  exception when sqlstate 'PT409' then null;
  end;
  if public.cms_publish_reviewed('{"articles": [], "cms_extra_courses": []}')->>'revision' is distinct from result->>'revision' then
    raise exception 'Empty promotion changed the revision';
  end if;
end $$;
-- A running build must see a different revision after a withdrawal,
-- even when no records remain to be promoted on the next rebuild.
do $$
declare
  before_build uuid := (select revision from public.cms_publication);
  after_change uuid;
  result jsonb;
begin
  update public.articles set title = 'Private edit', publish_status = 'draft' where slug = 'reviewed-article';
  if (select revision from public.cms_publication) is distinct from before_build then
    raise exception 'Private draft invalidated the live build';
  end if;
  update public.articles set publish_status = 'not_published', published_data = null where slug = 'reviewed-article';
  select revision into strict after_change from public.cms_publication;
  if after_change = before_build then raise exception 'Unpublish during build was missed'; end if;
  delete from public.articles where slug = 'reviewed-article';
  if (select revision from public.cms_publication) is distinct from after_change then
    raise exception 'Deleting a withdrawn row invalidated the live build';
  end if;
  before_build := after_change;
  update public.cms_extra_courses set publish_status = 'draft' where slug = 'reviewed-course';
  delete from public.cms_extra_courses where slug = 'reviewed-course';
  result := public.cms_publish_reviewed('{"articles": [], "cms_extra_courses": []}');
  after_change := (result->>'revision')::uuid;
  if (result->>'published')::int <> 0 or after_change = before_build then
    raise exception 'Empty rebuild missed a deleted live extension snapshot';
  end if;
  insert into public.redirect_rules(source_path, target_url, status_code) values ('before-review','/new','301');
  if (select revision from public.cms_publication) = after_change then raise exception 'Redirect insert missed'; end if;
  select revision into strict before_build from public.cms_publication;
  update public.redirect_rules set hits = 42 where source_path = 'before-review';
  if (select revision from public.cms_publication) <> before_build then raise exception 'Hits changed publication'; end if;
  update public.redirect_rules set target_url = '/changed' where source_path = 'before-review';
  select revision into strict after_change from public.cms_publication;
  if after_change = before_build then raise exception 'Redirect edit missed'; end if;
  delete from public.redirect_rules where source_path = 'before-review';
  if (select revision from public.cms_publication) = after_change then raise exception 'Redirect deletion missed'; end if;
end $$;
rollback;
\echo Verified withdrawal, deletion, empty rebuild and redirect revision changes.
\echo Verified atomic reviewed publication, rollback, revision proof and permissions.

-- Per-record publication uses the same database guard for production and staging.
begin;
do $$
declare
  caller text;
begin
  foreach caller in array array['anon', 'authenticated', 'outside_client'] loop
    if has_function_privilege(caller, 'public.cms_publish_reviewed_at(jsonb, uuid)', 'execute') or
       has_function_privilege(caller, 'public.cms_apply_selection(jsonb, uuid, jsonb, jsonb)', 'execute') then
      raise exception 'Unexpected selected publication permissions for %', caller;
    end if;
  end loop;
end $$;

set local role service_role;
insert into public.articles(title, slug, publish_status) values
  ('Approved draft', 'selected-only', 'draft'),
  ('Still queued', 'still-waiting', 'queued_to_publish');
insert into public.cms_extra_courses(title,slug,summary,publish_status)
  values ('Selected course','selected-course','Summary','queued_to_publish');
do $$
declare
  items jsonb := jsonb_build_object(
    'articles', (select jsonb_agg(jsonb_build_object('id',id,'modifiedAt',updated_at)) from public.articles where slug = 'selected-only'),
    'cms_extra_courses', (select jsonb_agg(jsonb_build_object('id',id,'modifiedAt',updated_at)) from public.cms_extra_courses where slug = 'selected-course')
  );
  initial uuid := (select revision from public.cms_publication);
  columns_by_table jsonb := '{"articles":{"title":"title","slug":"slug","seoTitle":"seo_title"},"cms_extra_courses":{"title":"title","slug":"slug","summary":"summary"}}';
  stage jsonb := '{"site":"sample","revision":"stage","collections":{},"redirects":[]}';
  result jsonb;
begin
  begin
    perform public.cms_apply_selection(items, gen_random_uuid(), columns_by_table);
    raise exception 'Stale live revision published';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.cms_apply_selection(jsonb_set(items,'{articles,0,modifiedAt}','"2000-01-01T00:00:00Z"'), initial, content => stage);
    raise exception 'Staged a stale selection';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.cms_apply_selection(jsonb_set(items,'{articles}',(items->'articles') || (items->'articles')), initial, columns_by_table);
    raise exception 'Published a duplicate selection';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.cms_apply_selection(items, initial, columns_by_table - 'cms_extra_courses');
    raise exception 'Missing fields should have aborted both writes';
  exception when sqlstate 'PT400' then null;
  end;
  perform public.cms_apply_selection(items, initial, content => stage);
  if (select revision from public.cms_publication) <> initial or
     (select snapshot from public.cms_staging_content where id = 1) is distinct from stage or
     (select published_data from public.articles where slug = 'selected-only') is not null then
    raise exception 'Staging promoted a selection or failed to stage it';
  end if;
  result := public.cms_apply_selection(items, initial, columns_by_table);
  if result->>'published' <> '2' or result->>'revision' = initial::text or
     (select published_data->>'title' from public.articles where slug = 'selected-only') is distinct from 'Approved draft' or
     (select published_data->>'summary' from public.cms_extra_courses where slug = 'selected-course') is distinct from 'Summary' or
     (select publish_status from public.articles where slug = 'still-waiting') <> 'queued_to_publish' or
     (select published_data from public.articles where slug = 'still-waiting') is not null then
    raise exception 'Selected publication did not isolate reviewed rows';
  end if;
end $$;
rollback;
\echo Verified selected publication, stale snapshots, extension records and staging isolation.
