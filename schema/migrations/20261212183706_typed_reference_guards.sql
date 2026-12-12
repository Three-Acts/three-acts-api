-- The API can explain a blocker before a delete. These checks also cover two
-- API instances writing concurrently under PostgREST's READ COMMITTED isolation.
begin;

create or replace function public.cms_check_reference()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  other_table text := tg_argv[0];
  column_name text := tg_argv[1];
  field_key text := tg_argv[2];
  multiple boolean := tg_argv[3]::boolean;
  working text;
  live text;
  blocked boolean;
  raw text;
  linked_id text;
  target_id text;
begin
  if tg_op = 'DELETE' then
    -- The row is locked for deletion. A prior writer held KEY SHARE until
    -- commit, so this new SELECT sees its links even if the DELETE waited.
    if multiple then
      working := format('nullif(%I, '''')::jsonb ? $1', column_name);
      live := 'nullif(published_data ->> $2, '''')::jsonb ? $1';
    else
      working := format('%I = $1', column_name);
      live := 'published_data ->> $2 = $1';
    end if;
    if other_table = tg_table_name then
      working := format('(id::text <> $1 and %s)', working);
    end if;
    execute format('select exists (select 1 from public.%I where %s or %s)', other_table, working, live)
      into blocked using old.id::text, field_key;
    if blocked then
      raise sqlstate 'PT409' using message = 'Another record now uses this item. Refresh and review its references before deleting.';
    end if;
    return old;
  end if;

  working := to_jsonb(new) ->> column_name;
  live := new.published_data ->> field_key;
  if tg_op = 'UPDATE' then
    -- Allow editors to repair a legacy link before replacing its live version.
    if working is not distinct from (to_jsonb(old) ->> column_name) then working := null; end if;
    if live is not distinct from (old.published_data ->> field_key) then live := null; end if;
  end if;
  foreach raw in array array[working, live] loop
    if raw is null or raw = '' then continue; end if;
    for linked_id in select jsonb_array_elements_text(case when multiple then raw::jsonb else jsonb_build_array(raw) end)
    loop
      -- A concurrent delete either waits for this transaction, or won the
      -- race already and this lookup returns no target. Require canonical IDs.
      execute format('select id::text from public.%I where id = $1 for key share', other_table)
        into target_id using linked_id::uuid;
      if linked_id is null or target_id is distinct from linked_id then
        raise sqlstate 'PT409' using message = 'A referenced item has changed. Refresh and choose an existing item.';
      end if;
    end loop;
  end loop;
  return new;
end;
$$;
revoke all on function public.cms_check_reference() from public;

-- Used at provisioning time only, including for custom editorial collections.
create or replace function public.cms_guard_reference(source_table text, target_table text, col text, field_key text, multiple boolean)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  link text := md5(source_table || '.' || col);
begin
  execute format('drop trigger if exists cms_source_%s on public.%I', link, source_table);
  execute format('create trigger cms_source_%s after insert or update of %I, published_data on public.%I
    for each row execute function public.cms_check_reference(%L, %L, %L, %L)',
    link, col, source_table, target_table, col, field_key, multiple);
  execute format('drop trigger if exists cms_target_%s on public.%I', link, target_table);
  execute format('create trigger cms_target_%s before delete on public.%I
    for each row execute function public.cms_check_reference(%L, %L, %L, %L)',
    link, target_table, source_table, col, field_key, multiple);
end;
$$;
revoke all on function public.cms_guard_reference(text, text, text, text, boolean) from public;

do $$
declare
  caller text;
begin
  for caller in select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
    execute format('revoke all on function public.cms_check_reference() from %I', caller);
    execute format('revoke all on function public.cms_guard_reference(text, text, text, text, boolean) from %I', caller);
  end loop;
  perform public.cms_guard_reference('case_studies', 'clients', 'client', 'client', false);
  perform public.cms_guard_reference('case_studies', 'services', 'services', 'services', true);
  perform public.cms_guard_reference('composer_examples', 'clients', 'client', 'client', false);
  perform public.cms_guard_reference('composer_examples', 'services', 'services', 'services', true);
  perform public.cms_guard_reference('faqs', 'faqs', 'translation_of', 'translationOf', false);
end $$;
commit;
