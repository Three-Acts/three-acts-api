begin;
do $$
declare
  caller text;
begin
  foreach caller in array array['anon','authenticated','outside_client'] loop
    if has_function_privilege(caller, 'public.cms_tick_schedules(text)', 'execute') or
      has_function_privilege(caller, 'public.cms_check_schedules(text,jsonb)', 'execute') or
      has_table_privilege(caller, 'public.cms_publication_schedules', 'select,insert,update,delete') or
      has_table_privilege(caller, 'public.cms_publication_clock', 'select,insert,update,delete') then
      raise exception 'Unexpected scheduling permissions for %', caller;
    end if;
  end loop;
end $$;

set local role service_role;
insert into public.articles(title,slug,publish_status) values ('Future', 'scheduled-story', 'queued_to_publish');
create temporary view schedule_input as select 'alpha/main' as site, '{"id":"actor","email":"a@b.example"}'::jsonb as actor,
  'production' as target, repeat('a',64) as version, title,
  jsonb_build_array(jsonb_build_object('collectionId','articles','id',id,'modifiedAt',updated_at)) as reviewed,
  jsonb_build_object('articles',jsonb_build_array(jsonb_build_object('id',id,'modifiedAt',updated_at))) as queues,
  now() + interval '1 day' as scheduled_at
  from public.articles where slug='scheduled-story';
do $$
declare
  batch jsonb := (select queues from schedule_input);
  rev uuid := (select revision from public.cms_publication);
begin
  begin
    insert into public.cms_publication_schedules(site, actor, target, version, title, reviewed, queues, scheduled_at) select * from schedule_input;
    raise exception 'Scheduling was allowed with the runner offline';
  exception when sqlstate 'PT503' then null;
  end;
  perform public.cms_tick_schedules('alpha/main');
  insert into public.cms_publication_schedules(site, actor, target, version, title, reviewed, queues, scheduled_at) select * from schedule_input;
  begin
    insert into public.cms_publication_schedules(site, actor, target, version, title, reviewed, queues, scheduled_at) select * from schedule_input;
    raise exception 'Duplicate schedule created';
  exception when sqlstate 'PT409' then null;
  end;
  if exists(select from public.cms_tick_schedules('alpha/main')) then raise exception 'Early claim'; end if;
  begin
    perform public.cms_publish_reviewed(batch);
    raise exception 'Full queue released reserved record early';
  exception when sqlstate 'PT423' then null;
  end;
  begin
    perform public.cms_apply_selection(batch, rev, '{"articles":{"slug":"slug"}}'::jsonb);
    raise exception 'Selected publication released reserved record early';
  exception when sqlstate 'PT423' then null;
  end;
  -- Subsequent edits do not inherit a reservation on the older snapshot.
  perform public.cms_check_schedules('production', jsonb_set(batch,'{articles,0,modifiedAt}','"2026-01-01T00:00:00Z"'));
  -- The other target is independently available until explicitly reserved too.
  perform public.cms_check_schedules('staging', batch);
  insert into public.cms_publication_schedules(site, actor, target, version, title, reviewed, queues, scheduled_at)
    select site, actor, 'staging', version, title, reviewed, queues, scheduled_at from schedule_input;
  begin
    perform public.cms_stage_reviewed(batch, rev, '{}'::jsonb);
    raise exception 'Early staging allowed';
  exception when sqlstate 'PT423' then null;
  end;
  update public.cms_publication_schedules set status='cancelled' where target='staging' and status='scheduled';
  perform public.cms_check_schedules('staging', batch);
end $$;

-- Advance the clock without waiting.
reset role;
update public.cms_publication_schedules set scheduled_at = now() - interval '1 minute';
set local role service_role;
do $$
declare
  job public.cms_publication_schedules;
begin
  if exists(select from public.cms_tick_schedules('bravo/main')) then raise exception 'Claimed another site'; end if;
  select * into strict job from public.cms_tick_schedules('alpha/main');
  if job.target <> 'production' or job.status <> 'running' then raise exception 'Claimed cancelled job'; end if;
  if exists(select from public.cms_tick_schedules('alpha/main')) then raise exception 'Repeated claim'; end if;
  update public.cms_publication_schedules set status='cancelled' where id=job.id and status='scheduled';
  if found then raise exception 'Cancelled a running job'; end if;
  perform public.cms_apply_selection(job.queues, (select revision from public.cms_publication), '{"articles":{"slug":"slug"}}'::jsonb);
  if (select published_data->>'slug' from public.articles where slug='scheduled-story') is distinct from 'scheduled-story' then
    raise exception 'Reserved record not promoted at due time';
  end if;
  update public.cms_publication_schedules set status='deploying' where id=job.id;
  if not exists(select from public.cms_tick_schedules('alpha/main') where status = 'deploying') then raise exception 'No verification'; end if;
  update public.cms_publication_schedules set started_at=now()-interval '1 hour' where id=job.id;
  if exists(select from public.cms_tick_schedules('alpha/main')) then raise exception 'Timed-out attempt was retried'; end if;
  if not exists(select from public.cms_publication_schedules where status='failed' and id=job.id)
    then raise exception 'Timed-out attempt was not flagged'; end if;
end $$;
rollback;
