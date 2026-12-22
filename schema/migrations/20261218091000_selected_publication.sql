-- A separate contract keeps the original exact-queue functions fail-closed.
-- For production the API supplies registry column mappings, never field values.
-- For staging it supplies the prepared private build snapshot instead.
begin;
create or replace function public.cms_apply_selection(
  queues jsonb, live_revision uuid, columns_by_table jsonb default null, content jsonb default null
) returns jsonb language plpgsql security invoker
set search_path = ''
set lock_timeout = '4s'
as $$
declare
  target text;
  matched bigint;
  affected bigint;
  total bigint := 0;
  current_revision uuid;
  projection text;
begin
  if jsonb_typeof(queues) is distinct from 'object' or queues = '{}'::jsonb
     or (columns_by_table is null) = (content is null) then
    raise sqlstate 'PT400' using message = 'Invalid publication selection';
  end if;
  if to_regprocedure('public.cms_check_schedules(text,jsonb)') is not null then
    perform public.cms_check_schedules(case when content is null then 'production' else 'staging' end, queues);
  end if;

  -- Same lock order as full publication. No other record is promoted, even
  -- if another editor added it to the queue before this transaction began.
  for target in select jsonb_object_keys(queues) order by 1 loop
    if (target not in ('articles', 'authors', 'article_categories', 'faqs', 'testimonials', 'clients',
                       'services', 'case_studies', 'composer_examples', 'products', 'product_categories',
                       'site_settings', 'page_settings')
        and (length(target) > 42 or target !~ '^cms_extra_[a-z][a-z0-9]*(_[a-z0-9]+)*$'))
       or jsonb_typeof(queues->target) <> 'array' or queues->target = '[]'::jsonb
       or to_regprocedure(format('public.%I()', 'cms_publish_' || target)) is null then
      raise sqlstate 'PT400' using message = 'Invalid publication collection';
    end if;
    execute format('lock table public.%I in share row exclusive mode', target);
    execute format(
      'select count(distinct saved.id) from public.%I saved
         join jsonb_to_recordset($1) as item(id uuid, "modifiedAt" timestamptz)
         on saved.id = item.id and saved.updated_at = item."modifiedAt"
         where saved.publish_status in (''draft'', ''queued_to_publish'')',
      target
    ) into matched using queues->target;
    if matched <> jsonb_array_length(queues->target) then
      raise sqlstate 'PT409' using message = 'The selected items changed';
    end if;
    total := total + matched;
  end loop;

  -- Any promotion, withdrawal, or redirect change since our dependency
  -- checks invalidates the overlay, for either destination.
  select revision into strict current_revision from public.cms_publication where id = 1 for update;
  if current_revision is distinct from live_revision then
    raise sqlstate 'PT409' using message = 'Published content changed';
  end if;
  if content is not null then
    insert into public.cms_staging_content (id, snapshot) values (1, content)
      on conflict (id) do update set snapshot = excluded.snapshot;
    return jsonb_build_object('published', total, 'revision', content->>'revision');
  end if;

  for target in select jsonb_object_keys(queues) order by 1 loop
    -- Match generated cms_publish_* projections, including extension columns.
    select string_agg(format('%L, %I', key, value), ', ') into projection
      from jsonb_each_text(columns_by_table->target);
    if projection is null then raise sqlstate 'PT400' using message = 'Missing publication fields'; end if;
    execute format(
      'update public.%I set published_data = jsonb_build_object(%s), publish_status = ''published''
         where id in (select item.id from jsonb_to_recordset($1) as item(id uuid))',
      target, projection
    ) using queues->target;
    get diagnostics affected = row_count;
    if affected <> jsonb_array_length(queues->target) then
      raise sqlstate 'PT409' using message = 'The selected items changed';
    end if;
  end loop;
  update public.cms_publication set revision = gen_random_uuid() where id = 1 returning revision into strict current_revision;
  return jsonb_build_object('published', total, 'revision', current_revision);
end;
$$;

-- A full queue still has the exact-set comparison in cms_publish_reviewed.
-- A separate individual promotion or withdrawal can change a dependency
-- without changing the queue at all. Pin the reviewed live revision too.
create or replace function public.cms_publish_reviewed_at(queues jsonb, live_revision uuid)
returns jsonb language plpgsql security invoker
set search_path = ''
set lock_timeout = '4s'
as $$
declare
  target text;
  current_revision uuid;
begin
  if jsonb_typeof(queues) is distinct from 'object' then
    raise sqlstate 'PT400' using message = 'Invalid publication queue';
  end if;
  -- Match the lock order of scheduled and selected publication.
  if to_regprocedure('public.cms_check_schedules(text,jsonb)') is not null then
    perform public.cms_check_schedules('production', queues);
  end if;
  for target in select jsonb_object_keys(queues) order by 1 loop
    if length(target) > 42 or target !~ '^[a-z][a-z0-9_]*$'
       or to_regprocedure(format('public.%I()', 'cms_publish_' || target)) is null then
      raise sqlstate 'PT400' using message = 'Invalid publication collection';
    end if;
    execute format('lock table public.%I in share row exclusive mode', target);
  end loop;
  select revision into strict current_revision from public.cms_publication where id = 1 for update;
  if current_revision is distinct from live_revision then
    raise sqlstate 'PT409' using message = 'Published content changed';
  end if;
  return public.cms_publish_reviewed(queues);
end;
$$;

revoke all on function public.cms_publish_reviewed_at(jsonb, uuid) from public;
revoke all on function public.cms_apply_selection(jsonb, uuid, jsonb, jsonb) from public;
do $$
declare
  browser_role name;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on function public.cms_publish_reviewed_at(jsonb, uuid) from %I', browser_role);
    execute format('revoke all on function public.cms_apply_selection(jsonb, uuid, jsonb, jsonb) from %I', browser_role);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.cms_publish_reviewed_at(jsonb, uuid) to service_role;
    grant execute on function public.cms_apply_selection(jsonb, uuid, jsonb, jsonb) to service_role;
  end if;
end $$;
notify pgrst, 'reload schema';
commit;
