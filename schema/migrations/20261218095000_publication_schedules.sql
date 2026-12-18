-- Apply after selected publication in every site database. Only service-role
-- requests can see the reviewed versions, creator or deployment tracking data.
begin;

create table if not exists public.cms_publication_clock (
  site text primary key,
  checked_at timestamptz not null
);
create table if not exists public.cms_publication_schedules (
  id uuid primary key default gen_random_uuid(),
  site text not null,
  actor jsonb not null check (actor ?& array['id','email']),
  target text not null check (target in ('production', 'staging')),
  version text not null check (version ~ '^[a-f0-9]{64}$'),
  title text not null,
  reviewed jsonb not null check (jsonb_array_length(reviewed) between 1 and 3000),
  item_count integer generated always as (jsonb_array_length(reviewed)) stored,
  queues jsonb not null check (jsonb_typeof(queues) = 'object'),
  scheduled_at timestamptz not null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  status text not null default 'scheduled'
    check (status in ('scheduled','running','deploying','published','failed','cancelled')),
  deployment jsonb,
  message text
);
alter table public.cms_publication_clock enable row level security;
alter table public.cms_publication_schedules enable row level security;
create index if not exists cms_schedules_due on public.cms_publication_schedules(site, status, scheduled_at);
create unique index if not exists cms_schedules_executing on public.cms_publication_schedules(site, target)
  where status in ('running', 'deploying');

-- Each dedicated database serves one site. Serialize reservations and
-- promotions on the same target. A later edit has a new modifiedAt, so a
-- stale reservation cannot lock that edit. Once claimed the item is due.
create or replace function public.cms_check_schedules(destination text, queues jsonb)
returns void language plpgsql security invoker set search_path = '' set lock_timeout = '4s' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('cms:schedules:' || destination, 0));
  if exists (
    with requested as (
      select q.key, r.value from jsonb_each(queues) q cross join lateral jsonb_array_elements(q.value) r
    )
    select 1 from public.cms_publication_schedules s
      cross join lateral jsonb_each(s.queues) q
      cross join lateral jsonb_array_elements(q.value) r
      join requested i on i.key = q.key and i.value = r.value
    where s.target = destination and s.status = 'scheduled'
  ) then
    raise sqlstate 'PT423' using message = 'Publication scheduled';
  end if;
end;
$$;

create or replace function public.cms_reserve_schedule()
returns trigger language plpgsql security invoker set search_path = '' set lock_timeout = '4s' as $$
declare
  tab text;
  matches bigint;
  total bigint := 0;
begin
  if not exists(select 1 from public.cms_publication_clock
    where site = new.site and checked_at >= now() - interval '5 minutes') then
    raise sqlstate 'PT503' using message = 'No recent scheduler heartbeat';
  end if;
  if new.scheduled_at <= now() then
    raise sqlstate 'PT400' using message = 'Schedule must be in the future';
  end if;
  begin
    perform public.cms_check_schedules(new.target, new.queues);
  exception when sqlstate 'PT423' then
    raise sqlstate 'PT409' using message = 'Already scheduled';
  end;
  if (select count(*) from public.cms_publication_schedules
      where site = new.site and target = new.target and status = 'scheduled') >= 250 then
    raise sqlstate 'PT409' using message = 'Too many pending schedules';
  end if;

  -- The editor may have changed the item, or a publication may have won
  -- the race for the lock, since the API reviewed the proposed selection.
  for tab in select jsonb_object_keys(new.queues) order by 1 loop
    if length(tab) > 42 or tab !~ '^[a-z][a-z0-9_]*$' or
       to_regprocedure(format('public.%I()', 'cms_publish_' || tab)) is null then
      raise sqlstate 'PT400' using message = 'Invalid collection';
    end if;
    execute format(
      'select count(*) from public.%I c join jsonb_to_recordset($1) as i(id uuid, "modifiedAt" timestamptz)
       on c.id = i.id and c.updated_at = i."modifiedAt" where c.publish_status in (''draft'',''queued_to_publish'')', tab
    ) into matches using new.queues->tab;
    total := total + matches;
  end loop;
  if total <> jsonb_array_length(new.reviewed) then
    raise sqlstate 'PT409' using message = 'Saved versions changed';
  end if;
  return new;
end;
$$;
drop trigger if exists cms_reserve_schedule on public.cms_publication_schedules;
create trigger cms_reserve_schedule before insert on public.cms_publication_schedules
  for each row execute function public.cms_reserve_schedule();

-- Keep the complete existing queue comparison and promotion in the same
-- transaction. cms_apply_selection checks the same guard for smaller sets.
do $$
begin
  if to_regprocedure('public.cms_base_publish_reviewed(jsonb)') is null then
    alter function public.cms_publish_reviewed(jsonb) rename to cms_base_publish_reviewed;
    alter function public.cms_stage_reviewed(jsonb, uuid, jsonb) rename to cms_base_stage_reviewed;
  end if;
end $$;
create or replace function public.cms_publish_reviewed(queues jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  perform public.cms_check_schedules('production', queues);
  return public.cms_base_publish_reviewed(queues);
end;
$$;
create or replace function public.cms_stage_reviewed(queues jsonb, live_revision uuid, content jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform public.cms_check_schedules('staging', queues);
  perform public.cms_base_stage_reviewed(queues, live_revision, content);
end;
$$;

-- One outstanding build per target. A second tick can poll a deployment,
-- but never repeats an uncertain promotion or build after a worker dies.
create or replace function public.cms_tick_schedules(site_key text)
returns setof public.cms_publication_schedules language plpgsql security invoker
set search_path = '' set lock_timeout = '4s' as $$
declare
  dest text;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('cms:worker:' || site_key, 0)) then return; end if;
  insert into public.cms_publication_clock values (site_key, now())
    on conflict (site) do update set checked_at = excluded.checked_at;
  update public.cms_publication_schedules
    set status = 'failed', message = 'Publication timed out. Check the content and deployment before trying again.'
    where site = site_key and ((status = 'running' and started_at < now() - interval '10 minutes')
      or (status = 'deploying' and started_at < now() - interval '30 minutes'));
  return query select * from public.cms_publication_schedules where site = site_key and status = 'deploying';
  foreach dest in array array['production','staging'] loop
    if exists (select 1 from public.cms_publication_schedules
      where site = site_key and target = dest and status in ('running','deploying')) then continue; end if;
    return query update public.cms_publication_schedules set status = 'running', started_at = now()
      where id = (select id from public.cms_publication_schedules
        where site = site_key and target = dest and status = 'scheduled' and scheduled_at <= now()
        order by scheduled_at, created_at limit 1 for update skip locked) returning *;
  end loop;
end;
$$;

do $$
declare
  obj text;
  browser_role name;
begin
  foreach obj in array array[
    'table public.cms_publication_schedules', 'table public.cms_publication_clock',
    'function public.cms_tick_schedules(text)', 'function public.cms_check_schedules(text,jsonb)',
    'function public.cms_reserve_schedule()', 'function public.cms_publish_reviewed(jsonb)',
    'function public.cms_stage_reviewed(jsonb,uuid,jsonb)'
  ] loop
    execute 'revoke all on ' || obj || ' from public';
    for browser_role in select rolname from pg_roles where rolname in ('anon','authenticated','service_role') loop
      execute format('revoke all on %s from %I', obj, browser_role);
    end loop;
    if obj like 'function %' and exists (select 1 from pg_roles where rolname = 'service_role') then
      execute 'grant execute on ' || obj || ' to service_role';
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update (status, started_at, message, deployment) on public.cms_publication_schedules to service_role;
    grant select, insert, update (checked_at) on public.cms_publication_clock to service_role;
  end if;
end $$;
notify pgrst, 'reload schema';
commit;
