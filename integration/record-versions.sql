-- Site migrations install the same history trigger for existing collections
-- and for custom editorial tables provisioned after the migration.
begin;
do $$
declare
  caller text;
begin
  foreach caller in array array['anon', 'authenticated', 'outside_client'] loop
    if has_table_privilege(caller, 'public.cms_record_versions', 'select,insert,update,delete') or
       has_function_privilege(caller, 'public.cms_capture_version()', 'execute') then
      raise exception 'Unexpected history permissions for %', caller;
    end if;
  end loop;
  if exists (select from pg_trigger where tgname = 'cms_capture_version'
             and tgrelid in ('public.orders'::regclass, 'public.customers'::regclass,
                             'public.media_library'::regclass, 'public.form_submissions'::regclass)) then
    raise exception 'Operational data must not be captured';
  end if;
end $$;

set local role service_role;
do $$
declare
  item uuid;
  content jsonb;
begin
  insert into public.cms_extra_courses (title, slug, summary, publish_status)
    values ('First version', 'history-fixture', 'Private copy', 'draft') returning id into item;
  update public.cms_extra_courses set publish_status = 'queued_to_publish' where id = item;
  update public.cms_extra_courses set title = 'Second version' where id = item;
  begin
    update public.cms_extra_courses set title = 'Rolled back' where id = item;
    raise sqlstate 'P9001' using message = 'Force a failed edit';
  exception when sqlstate 'P9001' then null;
  end;
  select snapshot into strict content from public.cms_record_versions
    where collection_table = 'cms_extra_courses' and record_id = item::text;
  if content->>'title' is distinct from 'First version' or content ?| array['published_data','publish_status','updated_at','id'] then
    raise exception 'Incorrect version snapshot %', content;
  end if;
  delete from public.cms_extra_courses where id = item;
  if exists (select from public.cms_record_versions where record_id = item::text) then
    raise exception 'Deleted records must not leave historical copies';
  end if;

  insert into public.products(title, slug, inventory, publish_status)
    values ('Previous name', 'product-history-fixture', 10, 'draft') returning id into item;
  update public.products set inventory = 9 where id = item;
  update public.products set title = 'New name' where id = item;
  select snapshot into strict content from public.cms_record_versions
    where collection_table = 'products' and record_id = item::text;
  if content->>'title' is distinct from 'Previous name' or content ?| array['inventory','availability'] then
    raise exception 'Incorrect product version %', content;
  end if;
end $$;
rollback;
