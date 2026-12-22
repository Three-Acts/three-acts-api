-- Keep the public article modification time alongside the live snapshot.
-- Updating articles.updated_at would invalidate reviews and scheduled jobs.
begin;
lock table public.articles in share row exclusive mode;
create table if not exists public.cms_article_publication_times (
  article_id uuid primary key references public.articles(id) on delete cascade,
  modified_at timestamptz not null
);
alter table public.cms_article_publication_times enable row level security;
revoke all on public.cms_article_publication_times from public;

-- No historical promotion time is available for older drafts. Use their
-- live article date, falling back to creation, never their working edit time.
insert into public.cms_article_publication_times (article_id, modified_at)
select id, case when publish_status = 'published' then updated_at
                else coalesce(nullif(published_data->>'publishedAt', '')::timestamptz, created_at) end
  from public.articles where published_data is not null
  and publish_status in ('published', 'draft', 'queued_to_publish')
on conflict (article_id) do nothing;

-- Both the generated queue RPC and cms_apply_selection write published_data.
-- Keeping this separate from articles avoids creating a version on promotion.
create or replace function public.cms_stamp_article_publication()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.published_data is null then
    delete from public.cms_article_publication_times where article_id = new.id;
  elsif new.publish_status = 'published' then
    insert into public.cms_article_publication_times (article_id, modified_at)
      values (new.id, new.updated_at)
      on conflict (article_id) do update set modified_at = excluded.modified_at;
  end if;
  return null;
end $$;
revoke all on function public.cms_stamp_article_publication() from public;
do $$
declare
  caller text;
begin
  for caller in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.cms_article_publication_times from %I', caller);
    execute format('revoke all on function public.cms_stamp_article_publication() from %I', caller);
  end loop;
  if exists (select from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.cms_article_publication_times to service_role;
    grant execute on function public.cms_stamp_article_publication() to service_role;
  end if;
end $$;
drop trigger if exists cms_stamp_article_publication on public.articles;
create trigger cms_stamp_article_publication after insert or update of published_data on public.articles
  for each row execute function public.cms_stamp_article_publication();
notify pgrst, 'reload schema';
commit;
