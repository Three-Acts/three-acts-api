-- Publication history is private. This RPC never grants the browser access
-- to checkpoints or accepts a client-supplied directory or permission list.
begin;
create function public.source_history(
  ws text, website text, actor_id text, session_nonce text, operation text, input jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  n integer := least(100, greatest(1, coalesce((input->>'limit')::integer, 25)));
  skip_rows integer := greatest(0, coalesce((input->>'offset')::integer, 0));
  checkpoint source_private.checkpoints%rowtype;
  result jsonb;
begin
  if operation is distinct from 'history' or actor_id is null then
    raise sqlstate 'PT403' using message='Access denied';
  end if;
  perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
  if not exists (
    select from source_private.people p
      left join source_private.members m on m.person=p.id and m.workspace=ws
      where p.id=actor_id and (p.agency_role in ('owner','admin') or m.role='admin')
  ) then raise sqlstate 'PT403' using message='Administrator required'; end if;

  if input->>'revision' is null then
    select coalesce(jsonb_agg(row_data order by row_data."publishedAt" desc, row_data.revision),'[]') into result from (
      select revision, published_at as "publishedAt", actor, jsonb_array_length(records) as "itemCount"
      from source_private.checkpoints where workspace=ws and site=website
      order by published_at desc, revision limit n offset skip_rows
    ) row_data;
    return jsonb_build_object('versions',result);
  end if;
  select * into checkpoint from source_private.checkpoints
    where workspace=ws and site=website and revision=(input->>'revision')::uuid;
  if not found then raise sqlstate 'PT404' using message='Version unavailable'; end if;
  select coalesce(jsonb_agg(rows.item order by rows.pos),'[]') into result from (
    select item, pos from jsonb_array_elements(checkpoint.records) with ordinality r(item,pos)
    where (input->>'collectionId' is null or item->>'collection'=input->>'collectionId')
      and (input->>'recordId' is null or item->>'id'=input->>'recordId')
    order by pos limit n offset skip_rows
  ) rows;
  return jsonb_build_object('revision',checkpoint.revision,'publishedAt',checkpoint.published_at,
    'actor',checkpoint.actor,'collections',checkpoint.collections,'records',result);
end $$;
revoke all on function public.source_history(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_history(text,text,text,text,text,jsonb) to service_role;

-- Directory updates and CMS commits serialize on the same site row. The
-- generation bump in sync_directory rejects stale commits after a removal.
create function source_private.guard_schema_removal() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous jsonb; updated jsonb; field_key text; cid text;
begin
  for previous in select value from jsonb_array_elements(old.collections) loop
    cid := previous->>'id';
    select value into updated from jsonb_array_elements(new.collections) where value->>'id'=cid;
    if updated is null then
      if exists (select from source_private.records where workspace=new.workspace and site=new.slug and collection=cid) then
        raise sqlstate 'PT409' using message='Collection is not empty';
      end if;
      continue;
    end if;
    for field_key in
      select value->>'key' from jsonb_array_elements(previous->'fields')
      except select value->>'key' from jsonb_array_elements(updated->'fields')
    loop
      if exists (
        select from source_private.records r where workspace=new.workspace and site=new.slug and collection=cid
        and (r.payload->'values'->field_key not in ('null'::jsonb,'""'::jsonb,'[]'::jsonb)
          or r.payload->'liveValues'->field_key not in ('null'::jsonb,'""'::jsonb,'[]'::jsonb))
      ) then raise sqlstate 'PT409' using message='Field still has values'; end if;
      update source_private.records set payload=(payload #- array['values',field_key]) #- array['liveValues',field_key]
        where workspace=new.workspace and site=new.slug and collection=cid
          and (payload->'values' ? field_key or payload->'liveValues' ? field_key);
    end loop;
  end loop;
  return new;
end $$;
revoke all on function source_private.guard_schema_removal() from public,anon,authenticated,service_role;
create trigger source_schema_removal after update of collections on source_private.sites
  for each row when (old.collections is distinct from new.collections)
  execute function source_private.guard_schema_removal();

-- Fail closed when an API deployment precedes this migration.
create function public.source_schema_guard() returns boolean
language sql security definer set search_path='' as $$
  select exists (select from pg_catalog.pg_trigger where tgrelid='source_private.sites'::regclass
    and tgname='source_schema_removal' and tgenabled in ('O','A'));
$$;
revoke all on function public.source_schema_guard() from public,anon,authenticated;
grant execute on function public.source_schema_guard() to service_role;
notify pgrst,'reload schema';
commit;
