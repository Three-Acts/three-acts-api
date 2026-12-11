-- The API enforces workspace membership and serves published snapshots.
-- Explicit grants expose only its service role to Supabase's Data API.
begin;

do $$
declare
  table_name text;
  browser_role name;
  publish_function text;
  has_service_role boolean := exists (select 1 from pg_roles where rolname = 'service_role');
begin
  foreach table_name in array array[
    'article_categories', 'articles', 'authors', 'case_studies', 'clients', 'composer_examples',
    'customers', 'discount_codes', 'faqs', 'form_submissions', 'media_library', 'orders',
    'page_settings', 'product_categories', 'product_reviews', 'products', 'redirect_rules',
    'services', 'site_settings', 'testimonials',
    -- Earlier migrations may still leave retired collection tables in place.
    'cms_users', 'content_blocks', 'experiments', 'feature_flags', 'launch_pages',
    'localization_strings', 'locations', 'people_directory', 'posts', 'product_catalog'
  ] loop
    if to_regclass(format('public.%I', table_name)) is null then
      continue;
    end if;

    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from public', table_name);

    publish_function := 'cms_publish_' || table_name;
    if to_regprocedure(format('public.%I()', publish_function)) is null then
      publish_function := null;
    else
      execute format('revoke execute on function public.%I() from public', publish_function);
    end if;

    for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
      execute format('revoke all on public.%I from %I', table_name, browser_role);
      if publish_function is not null then
        execute format('revoke execute on function public.%I() from %I', publish_function, browser_role);
      end if;
    end loop;

    if has_service_role then
      execute format('revoke all on public.%I from service_role', table_name);
      execute format('grant select, insert, update, delete on public.%I to service_role', table_name);
      if publish_function is not null then
        execute format('grant execute on function public.%I() to service_role', publish_function);
      end if;
    end if;
  end loop;
end;
$$;

commit;
