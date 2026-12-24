-- Keep the access, generation and publication checks from 008. Remove
-- per-site record and byte quotas. The default SDK read pages in SQL.
begin;
create or replace function public.source_cms(
  ws text, website text, actor_id text, session_nonce text, operation text, input jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  scope source_private.sites%rowtype;
  item jsonb; result jsonb; new_revision uuid; published timestamptz;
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
  -- Website builds read one public collection page at a time. Older
  -- clients and editorial operations keep the coherent full read below.
  if operation='read' and actor_id is null and input ? 'pageCollection' then
    with live as not materialized (
      select r.id, r.payload from source_private.records r
      where r.workspace=ws and r.site=website and r.collection=input->>'pageCollection'
        and jsonb_typeof(r.payload->'liveValues')='object'
        and r.payload->>'publishStatus' in ('draft','queued_to_publish','published')
    ), page as (
      select id,payload from live
      order by (payload->>'createdAt')::timestamptz desc, id collate "C"
      limit least(500,(input->>'limit')::int) offset (input->>'offset')::bigint
    )
    select jsonb_build_object('total',(select count(*) from live),'page',coalesce(jsonb_agg(
      jsonb_build_object('id',id,'publishStatus','published','createdAt',payload->'createdAt',
        'modifiedAt',payload->'modifiedAt','values',payload->'liveValues')
      order by (payload->>'createdAt')::timestamptz desc, id collate "C"),'[]'::jsonb))
    into result from page;
    return result;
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

revoke all on function public.source_cms(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_cms(text,text,text,text,text,jsonb) to service_role;
commit;
