-- What the dashboard needs from shared sites: what each published version is,
-- staging versions, restoring a whole website, and checks on saved values when
-- a field changes. Apply once after 007_shop_template.sql. Repeating it changes nothing.
begin;
alter table source_private.checkpoints
  add column if not exists event text not null default 'production'
    check (event in ('production','staging','scheduled','automatic','restored')),
  -- When the version that this one brought back was published.
  add column if not exists restored_from timestamptz check ((event='restored')=(restored_from is not null)),
  -- Listing versions never opens their content.
  add column if not exists item_count integer generated always as (jsonb_array_length(records)) stored;
-- Publishing waits for the site's lock. The time after that wait keeps versions in the order they went live.
alter table source_private.checkpoints alter column published_at set default clock_timestamp();

-- As in 001_source.sql, except that a version also records what it is.
create or replace function public.source_cms(
  ws text, website text, actor_id text, session_nonce text, operation text, input jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  scope source_private.sites%rowtype;
  item jsonb; result jsonb; new_revision uuid; published timestamptz; size_bytes bigint; item_count bigint;
begin
  if operation='commit' then
    select * into scope from source_private.sites where workspace=ws and slug=website and active for update;
  else
    select * into scope from source_private.sites where workspace=ws and slug=website and active;
  end if;
  if not found or not exists (select from source_private.projects p
    where p.workspace=ws and p.key=scope.project and p.active) then
    raise sqlstate 'PT404' using message='Site unavailable';
  end if;
  if actor_id is not null and not exists (
    select from source_private.people p
    left join source_private.members m on m.person=p.id and m.workspace=ws
    where p.id=actor_id and p.session_version is not distinct from session_nonce and (
      p.agency_role in ('owner','admin') or not m.restricted or
      exists(select from source_private.project_access a where a.workspace=ws and a.person=p.id and a.project=scope.project) or
      exists(select from source_private.site_access a where a.workspace=ws and a.person=p.id and a.site=website)
    )
  ) then raise sqlstate 'PT403' using message='Access denied'; end if;
  if operation='revision' then return to_jsonb(scope.revision); end if;
  if scope.collections is distinct from input->'collections' then
    raise sqlstate 'PT409' using message='Collection definitions changed';
  end if;
  if operation='read' then
    -- Even a public request made by a signed-in browser sees only live values.
    select coalesce(jsonb_object_agg(c.collection,c.rows),'{}'::jsonb) into result
    from (
      select r.collection,jsonb_agg(case
        when actor_id is not null then r.payload
        when r.collection='redirect-rules' then r.payload - 'briefData'
        else jsonb_build_object('id',r.id,'publishStatus','published',
          'createdAt',r.payload->'createdAt','modifiedAt',r.payload->'modifiedAt',
          'values',r.payload->'liveValues','liveValues',r.payload->'liveValues') end
        order by r.id) as rows
      from source_private.records r where r.workspace=ws and r.site=website and
        (actor_id is not null or r.collection='redirect-rules' or
         (jsonb_typeof(r.payload->'liveValues')='object' and r.payload->>'publishStatus' in ('draft','queued_to_publish','published')))
      group by r.collection
    ) c;
    return jsonb_build_object('records',result,'generation',scope.generation,'revision',scope.revision,
      'deletions',case when actor_id is null then '[]'::jsonb else scope.deletions end);
  end if;
  if operation is distinct from 'commit' or actor_id is null then
    raise sqlstate 'PT403' using message='Access denied';
  end if;
  if scope.generation is distinct from (input->>'generation')::bigint then
    raise sqlstate 'PT409' using message='Site changed during review';
  end if;
  for item in select value from jsonb_array_elements(input->'remove') loop
    delete from source_private.records where workspace=ws and site=website
      and collection=item->>'collection' and id=item->>'id';
  end loop;
  insert into source_private.records(workspace,site,collection,id,payload)
    select ws,website,x->>'collection',x#>>'{record,id}',x->'record'
    from jsonb_array_elements(input->'put') x
    on conflict (workspace,site,collection,id) do update set payload=excluded.payload;
  -- This adapter uses the existing in-process collection engine for a bounded
  -- editorial site. Never accept a write that makes the site unreadable.
  select count(*),coalesce(sum(octet_length(payload::text)),0) into item_count,size_bytes
    from source_private.records where workspace=ws and site=website;
  if item_count>3000 or size_bytes + octet_length((input->'deletions')::text)>8388608 then
    raise sqlstate 'PT413' using message='Site content exceeds shared CMS limit';
  end if;
  new_revision:=scope.revision;
  if (input->>'publish')::boolean then
    new_revision:=gen_random_uuid();
    insert into source_private.checkpoints(workspace,site,revision,actor,event,restored_from,collections,records)
      select ws,website,new_revision,actor_id,coalesce(input->>'event','production'),
        (select c.published_at from source_private.checkpoints c
          where c.workspace=ws and c.site=website and c.revision=(input->>'restoredFrom')::uuid),
        scope.collections,coalesce(jsonb_agg(jsonb_build_object(
        'collection',r.collection,'id',r.id,'values',case when r.collection='redirect-rules'
        then r.payload->'values' else r.payload->'liveValues' end)),'[]'::jsonb)
      from source_private.records r where r.workspace=ws and r.site=website
        and (r.collection='redirect-rules' or jsonb_typeof(r.payload->'liveValues')='object')
      returning published_at into published;
  end if;
  update source_private.sites set generation=generation+1,revision=new_revision,deletions=input->'deletions'
    where workspace=ws and slug=website;
  return jsonb_build_object('generation',scope.generation+1,'revision',new_revision,'publishedAt',published);
end $$;

-- As in 003_history_and_schema.sql, with what each version is, and one whole version for a restore.
create or replace function public.source_history(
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
      select revision, published_at as "publishedAt", actor, event, restored_from as "restoredFrom", item_count as "itemCount"
      from source_private.checkpoints where workspace=ws and site=website
      order by published_at desc, revision limit n offset skip_rows
    ) row_data;
    return jsonb_build_object('versions',result);
  end if;
  select * into checkpoint from source_private.checkpoints
    where workspace=ws and site=website and revision=(input->>'revision')::uuid;
  if not found then raise sqlstate 'PT404' using message='Version unavailable'; end if;
  if (input->>'whole')::boolean then
    -- Everything a restore needs, with the version that is live now.
    return jsonb_build_object('publishedAt',checkpoint.published_at,'collections',checkpoint.collections,'records',checkpoint.records,
      'latest',(select revision from source_private.checkpoints where workspace=ws and site=website and event<>'staging'
        order by published_at desc, revision limit 1));
  end if;
  select coalesce(jsonb_agg(rows.item order by rows.pos),'[]') into result from (
    select item, pos from jsonb_array_elements(checkpoint.records) with ordinality r(item,pos)
    where (input->>'collectionId' is null or item->>'collection'=input->>'collectionId')
      and (input->>'recordId' is null or item->>'id'=input->>'recordId')
    order by pos limit n offset skip_rows
  ) rows;
  return jsonb_build_object('revision',checkpoint.revision,'publishedAt',checkpoint.published_at,
    'actor',checkpoint.actor,'collections',checkpoint.collections,'records',result);
end $$;

-- As in 004_staging.sql, except that a reviewed staging publish is also a version. A private preview is not.
create or replace function public.source_staging(ws text, website text, actor_id text, session_nonce text,
  operation text, input jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  selected source_private.sites%rowtype;
  result jsonb;
begin
  if operation='stage' then
    if actor_id is null then raise sqlstate 'PT403' using message='Editor required'; end if;
    select * into selected from source_private.sites where workspace=ws and slug=website and active for update;
    -- Check current access and nonce under the same lock used for publication.
    perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
    if selected.generation is distinct from (input->>'generation')::bigint or
        selected.collections is distinct from input->'collections' then
      raise sqlstate 'PT409' using message='Site changed during staging';
    end if;
    result := input->'snapshot';
    if result->>'site' is distinct from (ws || '/' || website) or
       jsonb_typeof(result->'collections') is distinct from 'object' or
       jsonb_typeof(result->'redirects') is distinct from 'array' or
       (result->>'revision')::uuid is null then
      raise sqlstate 'PT409' using message='Incorrect staging snapshot';
    end if;
    insert into source_private.staging(workspace,site,snapshot,actor) values(ws,website,result,actor_id)
      on conflict(workspace,site) do update set snapshot=excluded.snapshot,actor=excluded.actor,staged_at=now();
    if not coalesce((result->>'preview')::boolean,false) then
      -- Products stay in the shop. What the snapshot leaves out is kept as it is live.
      insert into source_private.checkpoints(workspace,site,revision,actor,event,collections,records)
        select ws,website,(result->>'revision')::uuid,actor_id,'staging',selected.collections,coalesce(jsonb_agg(staged.item),'[]') from (
          select jsonb_build_object('collection',c.key,'id',r.value->'id','values',r.value->'values') as item
            from jsonb_each(result->'collections') c cross join lateral jsonb_array_elements(c.value) r
            where c.key not in ('products','product-categories','product-reviews')
          union all
          select jsonb_build_object('collection',r.collection,'id',r.id,'values',case when r.collection='redirect-rules'
              then r.payload->'values' else r.payload->'liveValues' end)
            from source_private.records r where r.workspace=ws and r.site=website and not (result->'collections' ? r.collection)
              and (r.collection='redirect-rules' or jsonb_typeof(r.payload->'liveValues')='object')
        ) staged;
    end if;
    update source_private.sites set generation=generation+1 where workspace=ws and slug=website;
    return result->'revision';
  elsif operation='read_staging' then
    -- The API authenticates the per-site build secret before this service-only RPC.
    perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
    select snapshot into result from source_private.staging where workspace=ws and site=website;
    return jsonb_build_object('snapshot',result);
  end if;
  raise sqlstate 'PT403' using message='Operation denied';
end $$;

create or replace function source_private.is_blank(value jsonb) returns boolean
language sql immutable set search_path='' as $$
  -- A field with several references keeps its list as text.
  select coalesce(value in ('null','""','[]','"[]"'),true);
$$;
revoke all on function source_private.is_blank(jsonb) from public,anon,authenticated,service_role;

-- As in 003_history_and_schema.sql, and refuses a change that saved values rule
-- out: an empty field can't become required, or paragraphs short text.
create or replace function source_private.guard_schema_removal() returns trigger
language plpgsql security definer set search_path='' as $$
declare previous jsonb; updated jsonb; field jsonb; earlier jsonb; field_key text; cid text;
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
        and not (source_private.is_blank(r.payload->'values'->field_key) and source_private.is_blank(r.payload->'liveValues'->field_key))
      ) then raise sqlstate 'PT409' using message='Field still has values'; end if;
      update source_private.records set payload=(payload #- array['values',field_key]) #- array['liveValues',field_key]
        where workspace=new.workspace and site=new.slug and collection=cid
          and (payload->'values' ? field_key or payload->'liveValues' ? field_key);
    end loop;
    for field in select value from jsonb_array_elements(updated->'fields') loop
      field_key := field->>'key';
      select value into earlier from jsonb_array_elements(previous->'fields') where value->>'key'=field_key;
      if coalesce((field->>'required')::boolean,false) and not coalesce((earlier->>'required')::boolean,false) and exists (
        select from source_private.records r where workspace=new.workspace and site=new.slug and collection=cid
        and (source_private.is_blank(r.payload->'values'->field_key)
          or (jsonb_typeof(r.payload->'liveValues')='object' and source_private.is_blank(r.payload->'liveValues'->field_key)))
      ) then raise sqlstate 'PT409' using message='Field is empty', detail=field->>'label'; end if;
      if earlier->>'type'='textarea' and field->>'type'='text' and exists (
        select from source_private.records r where workspace=new.workspace and site=new.slug and collection=cid
        and (r.payload->'values'->>field_key ~ '[\n\r]' or r.payload->'liveValues'->>field_key ~ '[\n\r]')
      ) then raise sqlstate 'PT409' using message='Text has paragraphs', detail=field->>'label'; end if;
    end loop;
  end loop;
  return new;
end $$;

-- The API needs this version of the checks above. An earlier one answers true.
drop function if exists public.source_schema_guard();
create function public.source_schema_guard() returns integer
language sql security definer set search_path='' as $$
  select 8 where exists (select from pg_catalog.pg_trigger where tgrelid='source_private.sites'::regclass
    and tgname='source_schema_removal' and tgenabled in ('O','A'));
$$;
revoke all on function public.source_schema_guard() from public,anon,authenticated;
grant execute on function public.source_schema_guard() to service_role;
notify pgrst,'reload schema';
commit;
