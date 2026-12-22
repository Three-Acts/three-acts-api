-- Run once per dedicated site database. A failed edit and its version roll
-- back together. Only prior working content is kept, never a second live copy.
begin;
create table if not exists public.cms_record_versions (
  id uuid primary key default gen_random_uuid(),
  sequence_id bigint generated always as identity,
  collection_table text not null,
  record_id text not null,
  saved_at timestamptz not null,
  snapshot jsonb not null
);
create index if not exists cms_versions_by_record
  on public.cms_record_versions (collection_table, record_id, sequence_id desc);
alter table public.cms_record_versions enable row level security;
revoke all on public.cms_record_versions from public;

create or replace function public.cms_capture_version()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  excluded text[] := array['id', 'created_at', 'updated_at', 'published_data', 'publish_status'];
  prior jsonb;
begin
  if tg_op = 'DELETE' then
    delete from public.cms_record_versions where collection_table = tg_table_name and record_id = old.id::text;
    return null;
  end if;
  -- Match the API's protected fields. An inventory write, usage increment or
  -- status change alone must not create a version of the editorial content.
  excluded := excluded || case tg_table_name
    when 'products' then array['inventory', 'availability']
    when 'discount_codes' then array['times_used']
    when 'page_settings' then array['page_path']
    when 'redirect_rules' then array['hits', 'last_hit_at', 'permanent', 'rule_id']
    when 'articles' then array['reading_time']
    when 'composer_examples' then array['reading_time', 'imported_from']
    else array[]::text[]
  end;
  if tg_table_name = 'redirect_rules' and (to_jsonb(old)->>'rule_id') like 'slug:%' then
    excluded := excluded || array['source_path', 'target_url'];
  end if;
  prior := to_jsonb(old) - excluded;
  if prior is distinct from (to_jsonb(new) - excluded) then
    insert into public.cms_record_versions (collection_table, record_id, saved_at, snapshot)
      values (tg_table_name, old.id::text, old.updated_at, prior);
  end if;
  return null;
end;
$$;
revoke all on function public.cms_capture_version() from public;
do $$
declare
  target text;
begin
  for target in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.cms_record_versions from %I', target);
    execute format('revoke all on function public.cms_capture_version() from %I', target);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, delete on public.cms_record_versions to service_role;
    grant execute on function public.cms_capture_version() to service_role;
  end if;
  for target in
    select tablename from pg_catalog.pg_tables
      where schemaname = 'public' and (
        tablename in ('articles', 'authors', 'article_categories', 'faqs', 'testimonials', 'clients',
                      'services', 'case_studies', 'composer_examples', 'products', 'product_categories',
                      'discount_codes', 'site_settings', 'page_settings', 'redirect_rules')
        or (tablename ~ '^cms_extra_[a-z][a-z0-9_]*$'
            and to_regprocedure(format('public.%I()', 'cms_publish_' || tablename)) is not null))
  loop
    execute format('drop trigger if exists cms_capture_version on public.%I', target);
    execute format('create trigger cms_capture_version after update or delete on public.%I
                    for each row execute function public.cms_capture_version()', target);
  end loop;
end $$;
commit;
