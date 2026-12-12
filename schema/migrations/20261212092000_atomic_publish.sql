-- A site owns a dedicated database. The build reads this marker before and
-- after collecting published snapshots. Batches, withdrawals and redirect
-- changes advance it in the transaction that changes the public inputs.
begin;
create table if not exists public.cms_publication (
  id smallint primary key check (id = 1),
  revision uuid not null default gen_random_uuid()
);
insert into public.cms_publication (id) values (1) on conflict (id) do nothing;
alter table public.cms_publication enable row level security;

-- A live snapshot can be withdrawn without any promotion. A draft or
-- requeued row still serves its previous snapshot until explicitly withdrawn.
-- Never rotate for an inventory patch, private draft or redirect hit counter.
create or replace function public.cms_track_withdrawal()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_table_name = 'redirect_rules' then
    if tg_op = 'UPDATE' and
       (old.source_path, old.target_url, old.status_code) is not distinct from
       (new.source_path, new.target_url, new.status_code) then return null; end if;
  else
    if old.published_data is null or old.publish_status not in ('published', 'draft', 'queued_to_publish') then
      return null;
    end if;
    if tg_op = 'UPDATE' and new.published_data is not null and
       new.publish_status in ('published', 'draft', 'queued_to_publish') then return null; end if;
  end if;
  update public.cms_publication set revision = gen_random_uuid() where id = 1;
  if not found then raise exception 'Missing publication marker'; end if;
  return null;
end;
$$;

-- Existing extensions may predate this migration. Future extensions attach
-- the same trigger when their snapshot support SQL is generated.
do $$
declare
  target text;
begin
  for target in
    select tablename from pg_catalog.pg_tables
      where schemaname = 'public'
        and to_regprocedure(format('public.%I()', 'cms_publish_' || tablename)) is not null
        and (tablename in ('articles', 'authors', 'article_categories', 'faqs', 'testimonials', 'clients',
                           'services', 'case_studies', 'composer_examples', 'products', 'product_categories',
                           'site_settings', 'page_settings')
             or tablename ~ '^cms_extra_[a-z][a-z0-9]*(_[a-z0-9]+)*$')
  loop
    execute format('drop trigger if exists cms_track_withdrawal on public.%I', target);
    execute format('create trigger cms_track_withdrawal after update or delete on public.%I
                    for each row execute function public.cms_track_withdrawal()', target);
  end loop;
end $$;
drop trigger if exists cms_track_withdrawal on public.redirect_rules;
create trigger cms_track_withdrawal after insert or update or delete on public.redirect_rules
  for each row execute function public.cms_track_withdrawal();

-- queues maps each enabled editorial table (including empty queues) to
-- [{id, modifiedAt}]. Only the API builds this map from registry metadata.
create or replace function public.cms_publish_reviewed(queues jsonb)
returns jsonb language plpgsql security invoker
set search_path = ''
set lock_timeout = '4s'
as $$
declare
  target text;
  expected jsonb;
  actual jsonb;
  affected bigint;
  total bigint := 0;
  current_revision uuid;
begin
  if jsonb_typeof(queues) is distinct from 'object' then
    raise sqlstate 'PT400' using message = 'Invalid publication queue';
  end if;

  -- Lock in a stable order. This prevents a new queued row appearing after
  -- the comparison and before the generated promotion function runs.
  for target in select jsonb_object_keys(queues) order by 1 loop
    if (target not in ('articles', 'authors', 'article_categories', 'faqs', 'testimonials', 'clients',
                       'services', 'case_studies', 'composer_examples', 'products', 'product_categories',
                       'site_settings', 'page_settings')
        and (length(target) > 42 or target !~ '^cms_extra_[a-z][a-z0-9]*(_[a-z0-9]+)*$'))
       or jsonb_typeof(queues->target) <> 'array'
       or to_regprocedure(format('public.%I()', 'cms_publish_' || target)) is null then
      raise sqlstate 'PT400' using message = 'Invalid publication collection';
    end if;
    execute format('lock table public.%I in share row exclusive mode', target);
    select jsonb_object_agg(item.id, item."modifiedAt") into expected
      from jsonb_to_recordset(queues->target) as item(id uuid, "modifiedAt" timestamptz);
    execute format(
      'select jsonb_object_agg(id, updated_at) from public.%I where publish_status = ''queued_to_publish''',
      target
    ) into actual;
    if expected is distinct from actual then
      raise sqlstate 'PT409' using message = 'Publication queue changed';
    end if;
  end loop;

  -- Match withdrawal-trigger lock ordering: collection before marker.
  select revision into strict current_revision from public.cms_publication where id = 1 for update;
  for target in select jsonb_object_keys(queues) order by 1 loop
    if jsonb_array_length(queues->target) = 0 then continue; end if;
    execute format('select public.%I()', 'cms_publish_' || target) into affected;
    if affected is distinct from jsonb_array_length(queues->target) then
      raise sqlstate 'PT409' using message = 'Publication queue changed';
    end if;
    total := total + affected;
  end loop;
  if total > 0 then
    update public.cms_publication set revision = gen_random_uuid() where id = 1 returning revision into strict current_revision;
  end if;
  return jsonb_build_object('published', total, 'revision', current_revision);
end;
$$;

revoke all on public.cms_publication from public;
revoke all on function public.cms_publish_reviewed(jsonb) from public;
revoke all on function public.cms_track_withdrawal() from public;
do $$
declare
  browser_role name;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.cms_publication from %I', browser_role);
    execute format('revoke all on function public.cms_publish_reviewed(jsonb) from %I', browser_role);
    execute format('revoke all on function public.cms_track_withdrawal() from %I', browser_role);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on public.cms_publication from service_role;
    grant select, update (revision) on public.cms_publication to service_role;
    grant execute on function public.cms_publish_reviewed(jsonb) to service_role;
  end if;
end $$;
commit;
