-- Run only against a disposable database after the published-snapshots migration.
-- Fixtures and status changes are rolled back; never used to change hosted data.
begin;

do $$ begin
  if (select published_data->>'title' from articles where slug = 'snapshot-fixture-live') is distinct from 'Original live' then
    raise exception 'Migration failed to backfill the existing published row';
  end if;
  if (select published_data from articles where slug = 'snapshot-fixture-draft') is not null then
    raise exception 'Migration incorrectly promoted an existing draft';
  end if;
  if has_function_privilege('anon', 'public.cms_publish_articles()', 'execute') then
    raise exception 'Anonymous role can execute publish RPC';
  end if;
  if not has_function_privilege('service_role', 'public.cms_publish_articles()', 'execute') then
    raise exception 'Service role cannot execute publish RPC';
  end if;
end $$;

update articles set title = 'Private revision', publish_status = 'draft' where slug = 'snapshot-fixture-live';
do $$ begin
  if (select published_data->>'title' from articles where slug = 'snapshot-fixture-live') is distinct from 'Original live' then
    raise exception 'Draft changed the live snapshot';
  end if;
end $$;

update articles set publish_status = 'queued_to_publish' where slug = 'snapshot-fixture-live';
select cms_publish_articles() as promoted_count;
do $$ begin
  if (select published_data->>'title' from articles where slug = 'snapshot-fixture-live') is distinct from 'Private revision' then
    raise exception 'Publication failed to capture working values';
  end if;
  if (select publish_status from articles where slug = 'snapshot-fixture-live') is distinct from 'published' then
    raise exception 'Publication failed to transition status';
  end if;
  if (select published_data from articles where slug = 'snapshot-fixture-draft') is not null then
    raise exception 'Publication promoted an unqueued draft';
  end if;
end $$;

update articles set publish_status = 'not_published', published_data = null where slug = 'snapshot-fixture-live';
do $$ begin
  if (select count(*) from articles where published_data is not null and publish_status in ('published','draft','queued_to_publish')) <> 0 then
    raise exception 'Unpublished item remained in the live query';
  end if;
end $$;

rollback;
