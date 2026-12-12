-- Run against fixture_courses after the shared and custom schema tests.
begin;
do $$
declare
  caller text;
begin
  foreach caller in array array['anon', 'authenticated', 'outside_client'] loop
    if has_function_privilege(caller, 'public.cms_publish_reviewed(jsonb)', 'execute') or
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
    perform public.cms_publish_reviewed(jsonb_set(queue, '{articles}', '[]'));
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
  result jsonb := public.cms_publish_reviewed(queue);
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
rollback;
\echo Verified atomic reviewed publication, rollback, revision proof and permissions.
