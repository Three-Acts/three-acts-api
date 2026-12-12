-- Apply the registry diff for optional FAQ translations and site-specific language order.
begin;
alter table "faqs" add column if not exists "translation_of" text;

alter table "faqs" add column if not exists "language" text;

alter table public."faqs" add column if not exists "published_data" jsonb;
update public."faqs" set "published_data" = jsonb_build_object('question', "question", 'answer', "answer", 'topic', "topic", 'sortOrder', "sort_order", 'translationOf', "translation_of", 'language', "language") where "publish_status" = 'published' and "published_data" is null;
create or replace function public."cms_publish_faqs"()
returns bigint language sql security invoker set search_path = '' as $$
  with promoted as (
    update public."faqs" set "published_data" = jsonb_build_object('question', "question", 'answer', "answer", 'topic', "topic", 'sortOrder', "sort_order", 'translationOf', "translation_of", 'language', "language"), "publish_status" = 'published'
    where "publish_status" = 'queued_to_publish' returning 1
  ) select count(*) from promoted;
$$;
revoke all on function public."cms_publish_faqs"() from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public."cms_publish_faqs"() from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function public."cms_publish_faqs"() from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public."cms_publish_faqs"() to service_role;
  end if;
  if to_regprocedure('public.cms_track_withdrawal()') is not null then
    drop trigger if exists cms_track_withdrawal on public."faqs";
    create trigger cms_track_withdrawal after update or delete on public."faqs"
      for each row execute function public.cms_track_withdrawal();
  end if;
end $$;

alter table "site_settings" add column if not exists "faq_languages" text;

alter table public."site_settings" add column if not exists "published_data" jsonb;
update public."site_settings" set "published_data" = jsonb_build_object('siteName', "site_name", 'titleTemplate', "title_template", 'defaultMetaDescription', "default_meta_description", 'defaultOgImage', "default_og_image", 'favicon', "favicon", 'analyticsProvider', "analytics_provider", 'analyticsId', "analytics_id", 'analyticsConsent', "analytics_consent", 'twitterHandle', "twitter_handle", 'locale', "locale", 'faqLanguages', "faq_languages", 'allowIndexing', "allow_indexing", 'schemaMarkup', "schema_markup") where "publish_status" = 'published' and "published_data" is null;
create or replace function public."cms_publish_site_settings"()
returns bigint language sql security invoker set search_path = '' as $$
  with promoted as (
    update public."site_settings" set "published_data" = jsonb_build_object('siteName', "site_name", 'titleTemplate', "title_template", 'defaultMetaDescription', "default_meta_description", 'defaultOgImage', "default_og_image", 'favicon', "favicon", 'analyticsProvider', "analytics_provider", 'analyticsId', "analytics_id", 'analyticsConsent', "analytics_consent", 'twitterHandle', "twitter_handle", 'locale', "locale", 'faqLanguages', "faq_languages", 'allowIndexing', "allow_indexing", 'schemaMarkup', "schema_markup"), "publish_status" = 'published'
    where "publish_status" = 'queued_to_publish' returning 1
  ) select count(*) from promoted;
$$;
revoke all on function public."cms_publish_site_settings"() from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public."cms_publish_site_settings"() from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function public."cms_publish_site_settings"() from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public."cms_publish_site_settings"() to service_role;
  end if;
  if to_regprocedure('public.cms_track_withdrawal()') is not null then
    drop trigger if exists cms_track_withdrawal on public."site_settings";
    create trigger cms_track_withdrawal after update or delete on public."site_settings"
      for each row execute function public.cms_track_withdrawal();
  end if;
end $$;
-- API validation gives editors corrective field errors. The indexes also
-- protect overlapping writes, including promotion of a renamed translation.
create unique index if not exists faqs_translation_language
  on public.faqs (translation_of, lower(replace(language, '_', '-')))
  where translation_of <> '' and language <> '';
create unique index if not exists faqs_live_translation_language
  on public.faqs ((published_data->>'translationOf'), lower(replace(published_data->>'language', '_', '-')))
  where published_data->>'translationOf' <> '' and published_data->>'language' <> '';
commit;
