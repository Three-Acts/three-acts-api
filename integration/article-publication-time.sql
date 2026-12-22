-- Run on the disposable fixture_courses database after the history migration.
begin;
do $$
declare
  caller text;
begin
  foreach caller in array array['anon', 'authenticated', 'outside_client'] loop
    if has_table_privilege(caller, 'public.cms_article_publication_times', 'select,insert,update,delete') or
       has_function_privilege(caller, 'public.cms_stamp_article_publication()', 'execute') then
      raise exception 'Unexpected article publication time access for %', caller;
    end if;
  end loop;
  if not exists (select from public.articles a join public.cms_article_publication_times t on t.article_id = a.id
                 where a.slug = 'snapshot-fixture-live' and t.modified_at = a.updated_at) then
    raise exception 'Existing publications must be backfilled';
  end if;
end $$;
set local role service_role;
do $$
declare
  item uuid;
  versions bigint;
  selected jsonb;
  original timestamptz := '2025-01-01T00:00:00Z';
begin
  insert into public.articles (title, slug, publish_status, published_data, updated_at)
    values ('Original', 'published-time', 'published', '{"title":"Original","slug":"published-time"}', original)
    returning id into item;
  update public.articles set title = 'Draft', publish_status = 'draft' where id = item;
  update public.articles set publish_status = 'queued_to_publish' where id = item;
  if (select modified_at from public.cms_article_publication_times where article_id = item) is distinct from original then
    raise exception 'Working edit or queue action changed the live date';
  end if;
  perform public.cms_publish_articles();
  if (select modified_at from public.cms_article_publication_times where article_id = item) is distinct from now() then
    raise exception 'Full publication did not advance the live date';
  end if;

  -- now() is constant within this rollback-only transaction.
  update public.cms_article_publication_times set modified_at = original where article_id = item;
  update public.articles set title = 'Selected', publish_status = 'draft' where id = item;
  select jsonb_build_object('articles', jsonb_build_array(jsonb_build_object('id', id, 'modifiedAt', updated_at)))
    into selected from public.articles where id = item;
  perform public.cms_apply_selection(selected, (select revision from public.cms_publication),
    '{"articles":{"title":"title","slug":"slug"}}');
  if (select modified_at from public.cms_article_publication_times where article_id = item) is distinct from now() then
    raise exception 'Selected publication did not advance the live date';
  end if;
  select count(*) into versions from public.cms_record_versions where collection_table = 'articles' and record_id = item::text;
  if versions <> 2 then raise exception 'Expected only two editorial versions, got %', versions; end if;
  update public.articles set publish_status = 'not_published', published_data = null where id = item;
  if exists (select from public.cms_article_publication_times where article_id = item) then
    raise exception 'Withdrawn article retained its publication date';
  end if;
end $$;
rollback;
