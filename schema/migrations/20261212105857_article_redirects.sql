-- Keep opt-in aliases inside the promoted article, in the same publication transaction.
begin;
alter table public.articles add column if not exists previous_slugs text;
alter table public."articles" add column if not exists "published_data" jsonb;
update public."articles" set "published_data" = jsonb_build_object('title', "title", 'slug', "slug", 'previousSlugs', "previous_slugs", 'excerpt', "excerpt", 'body', "body", 'coverImage', "cover_image", 'author', "author", 'category', "category", 'tags', "tags", 'publishedAt', "published_at", 'readingTime', "reading_time", 'featured', "featured", 'seoTitle', "seo_title", 'seoDescription', "seo_description") where "publish_status" = 'published' and "published_data" is null;
create or replace function public."cms_publish_articles"()
returns bigint language sql security invoker set search_path = '' as $$
  with promoted as (
    update public."articles" set "published_data" = jsonb_build_object('title', "title", 'slug', "slug", 'previousSlugs', "previous_slugs", 'excerpt', "excerpt", 'body', "body", 'coverImage', "cover_image", 'author', "author", 'category', "category", 'tags', "tags", 'publishedAt', "published_at", 'readingTime', "reading_time", 'featured', "featured", 'seoTitle', "seo_title", 'seoDescription', "seo_description"), "publish_status" = 'published'
    where "publish_status" = 'queued_to_publish' returning 1
  ) select count(*) from promoted;
$$;
revoke all on function public."cms_publish_articles"() from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public."cms_publish_articles"() from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function public."cms_publish_articles"() from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public."cms_publish_articles"() to service_role;
  end if;
  if to_regprocedure('public.cms_track_withdrawal()') is not null then
    drop trigger if exists cms_track_withdrawal on public."articles";
    create trigger cms_track_withdrawal after update or delete on public."articles"
      for each row execute function public.cms_track_withdrawal();
  end if;
end $$;

-- The API reads this private revision before validating both tables. A row
-- lock prevents two edits to different records committing opposite edges.
-- The checked value is input only and always cleared before storage. Advance
-- once per statement so the whole CSV is checked against the same revision.
alter table public.cms_publication add column if not exists route_revision uuid not null default gen_random_uuid();
alter table public.articles add column if not exists checked_route_revision uuid;
alter table public.redirect_rules add column if not exists checked_route_revision uuid;

create or replace function public.cms_guard_routes()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  current_revision uuid;
begin
  if tg_level = 'STATEMENT' then
    update public.cms_publication set route_revision = gen_random_uuid() where id = 1;
    if not found then raise exception 'Missing publication marker'; end if;
    return null;
  end if;
  if new.checked_route_revision is not null then
    select route_revision into strict current_revision from public.cms_publication where id = 1 for update;
    if new.checked_route_revision <> current_revision then
      raise sqlstate 'PT409' using message = 'Article addresses or redirects changed. Check the latest paths and try again.';
    end if;
    new.checked_route_revision := null;
  end if;
  return new;
end;
$$;
revoke all on function public.cms_guard_routes() from public;
do $$
declare
  target text;
  browser_role name;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on function public.cms_guard_routes() from %I', browser_role);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select (route_revision), update (route_revision) on public.cms_publication to service_role;
  end if;
  foreach target in array array['articles', 'redirect_rules'] loop
    execute format('drop trigger if exists cms_check_routes on public.%I', target);
    execute format('create trigger cms_check_routes before insert or update on public.%I
                    for each row execute function public.cms_guard_routes()', target);
    execute format('drop trigger if exists cms_rotate_routes on public.%I', target);
    execute format('create trigger cms_rotate_routes after insert or update or delete on public.%I
                    for each statement execute function public.cms_guard_routes()', target);
  end loop;
end $$;
notify pgrst, 'reload schema';
commit;
