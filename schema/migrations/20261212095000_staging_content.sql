-- Each site has one independent staging snapshot. Only the build service
-- reads it, and preparing it never changes a live row or empties the queue.
begin;
create table if not exists public.cms_staging_content (
  id smallint primary key check (id = 1),
  snapshot jsonb not null check (
    jsonb_typeof(snapshot) = 'object' and
    snapshot ?& array['site','revision','collections','redirects'] and
    octet_length(snapshot::text) <= 4194304
  )
);
alter table public.cms_staging_content enable row level security;

-- Recheck the complete reviewed queue at write time, including collections
-- with no queued rows. Match the lock order of cms_publish_reviewed.
create or replace function public.cms_stage_reviewed(queues jsonb, live_revision uuid, content jsonb)
returns void language plpgsql security invoker
set search_path = ''
set lock_timeout = '4s'
as $$
declare
  target text;
  expected jsonb;
  actual jsonb;
  current_revision uuid;
begin
  if jsonb_typeof(queues) is distinct from 'object' then
    raise sqlstate 'PT400' using message = 'Invalid staging queue';
  end if;
  for target in select jsonb_object_keys(queues) order by 1 loop
    if length(target) > 42 or target !~ '^[a-z][a-z0-9_]*$'
       or jsonb_typeof(queues->target) <> 'array'
       or to_regprocedure(format('public.%I()', 'cms_publish_' || target)) is null then
      raise sqlstate 'PT400' using message = 'Invalid staging collection';
    end if;
    execute format('lock table public.%I in share mode', target);
    select jsonb_object_agg(item.id, item."modifiedAt") into expected
      from jsonb_to_recordset(queues->target) as item(id uuid, "modifiedAt" timestamptz);
    execute format(
      'select jsonb_object_agg(id, updated_at) from public.%I where publish_status = ''queued_to_publish''',
      target
    ) into actual;
    if expected is distinct from actual then
      raise sqlstate 'PT409' using message = 'Staging queue changed';
    end if;
  end loop;
  -- Withdrawals, redirect edits and live promotions rotate this marker.
  select revision into strict current_revision from public.cms_publication where id = 1 for share;
  if current_revision is distinct from live_revision then
    raise sqlstate 'PT409' using message = 'Published content changed';
  end if;
  insert into public.cms_staging_content (id, snapshot) values (1, content)
    on conflict (id) do update set snapshot = excluded.snapshot;
end;
$$;

revoke all on public.cms_staging_content from public;
revoke all on function public.cms_stage_reviewed(jsonb, uuid, jsonb) from public;
do $$
declare
  browser_role name;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.cms_staging_content from %I', browser_role);
    execute format('revoke all on function public.cms_stage_reviewed(jsonb, uuid, jsonb) from %I', browser_role);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on public.cms_staging_content from service_role;
    grant select, insert, update (snapshot) on public.cms_staging_content to service_role;
    grant execute on function public.cms_stage_reviewed(jsonb, uuid, jsonb) to service_role;
  end if;
end $$;
notify pgrst, 'reload schema';
commit;
