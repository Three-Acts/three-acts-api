-- Apply after agency-documents.sql and the request-limits migration, once per agency.
-- A private projection preserves the existing directory's compare-and-swap contract.
begin;
create schema source_private;
revoke all on schema source_private from public, anon, authenticated, service_role;
create table source_private.people (
  id text primary key, email text unique not null, name text not null,
  session_version text, agency_role text check (agency_role in ('owner','admin','editor'))
);
create unique index single_owner on source_private.people (agency_role) where agency_role='owner';
create table source_private.workspaces (
  key text primary key, slug text not null, name text not null, active boolean not null
);
create unique index active_address on source_private.workspaces (slug) where active;
create table source_private.projects (
  workspace text references source_private.workspaces, key text, name text not null,
  active boolean not null, primary key (workspace,key)
);
create table source_private.sites (
  workspace text, slug text, project text not null, name text not null, active boolean not null,
  collections jsonb not null default '[]' check (jsonb_typeof(collections)='array'),
  generation bigint not null default 0, revision uuid not null default gen_random_uuid(),
  deletions jsonb not null default '[]',
  primary key (workspace,slug),
  foreign key(workspace,project) references source_private.projects
);
create index project_sites on source_private.sites (workspace,project);
create table source_private.members (
  workspace text references source_private.workspaces, person text references source_private.people,
  role text not null check(role in ('admin','editor')), restricted boolean not null,
  primary key (workspace,person), check (not restricted or role='editor')
);
create index person_workspaces on source_private.members(person);
create table source_private.project_access (
  workspace text, person text, project text, primary key(workspace,person,project),
  foreign key(workspace,person) references source_private.members on delete cascade,
  foreign key(workspace,project) references source_private.projects
);
create table source_private.site_access (
  workspace text, person text, site text, primary key(workspace,person,site),
  foreign key(workspace,person) references source_private.members on delete cascade,
  foreign key(workspace,site) references source_private.sites
);
create table source_private.records (
  workspace text, site text, collection text, id text,
  payload jsonb not null check (jsonb_typeof(payload)='object' and payload->>'id'=id
    and jsonb_typeof(payload->'values')='object'),
  primary key(workspace,site,collection,id),
  foreign key(workspace,site) references source_private.sites
);
create table source_private.checkpoints (
  workspace text, site text, revision uuid, published_at timestamptz not null default now(),
  actor text not null, collections jsonb not null, records jsonb not null,
  primary key(workspace,site,revision),
  foreign key(workspace,site) references source_private.sites
);
create index site_checkpoints on source_private.checkpoints(workspace,site,published_at desc);
-- No anonymous, signed-in browser or PostgREST table access, even if the
-- private schema is accidentally added to the set of exposed schemas.
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname='source_private' loop
    execute format('alter table source_private.%I enable row level security', t.tablename);
  end loop;
end $$;
revoke all on all tables in schema source_private from public, anon, authenticated, service_role;

-- The original directory retains passwords and invitations. A transaction that
-- cannot project its users, roles or sites cannot commit the directory either.
create or replace function source_private.sync_directory() returns trigger
language plpgsql security definer set search_path = '' as $$
declare d jsonb := new.document; w jsonb; m jsonb; k text;
begin
  if new.id <> 'agency' then return new; end if;

  if jsonb_typeof(d->'people') is distinct from 'array' or
     jsonb_typeof(d->'workspaces') is distinct from 'array' then
    raise exception 'Invalid directory';
  end if;
  -- Only replace the previous directory’s grants and identities. Hosted
  -- PostgREST rejects unconditional DELETE even in a trigger.
  if tg_op = 'UPDATE' then
    delete from source_private.members
      where workspace in (select value->>'key' from jsonb_array_elements(old.document->'workspaces'));
    delete from source_private.people
      where id in (select value->>'id' from jsonb_array_elements(old.document->'people'));
  end if;
  insert into source_private.people
  select p->>'id', p->>'email', p->>'name', p->>'sessionVersion', t->>'role'
  from jsonb_array_elements(d->'people') p
  left join jsonb_array_elements(d->'team') t on t->>'personId'=p->>'id';
  update source_private.workspaces set active=false where active;
  update source_private.projects set active=false where active;
  update source_private.sites set active=false where active;
  for w in select value from jsonb_array_elements(d->'workspaces') loop
    k:=w->>'key';
    insert into source_private.workspaces values(k,w->>'slug',w->>'name',true)
      on conflict (key) do update set slug=excluded.slug,name=excluded.name,active=true;
    insert into source_private.projects
      select k, p->>'key', p->>'name',true from jsonb_array_elements(w->'projects') p
      union all select k, s->>'slug',s->>'name',true from jsonb_array_elements(w->'sites') s where not (s ? 'projectKey')
      on conflict (workspace,key) do update set name=excluded.name,active=true;
    insert into source_private.sites as existing (workspace,slug,project,name,active,collections)
      select k, s->>'slug',coalesce(s->>'projectKey',s->>'slug'),s->>'name',true,
        coalesce(s->'collections','[]'::jsonb) from jsonb_array_elements(w->'sites') s
      on conflict (workspace,slug) do update set name=excluded.name,active=true,project=excluded.project,
        collections=excluded.collections,
        generation=existing.generation+case when existing.collections<>excluded.collections then 1 else 0 end;
    for m in select value from jsonb_array_elements(w->'members') loop
      insert into source_private.members values (k,m->>'personId',m->>'role',m ? 'access');
      insert into source_private.project_access
        select k,m->>'personId',x from jsonb_array_elements_text(m#>'{access,projects}') x;
      insert into source_private.site_access
        select k,m->>'personId',x from jsonb_array_elements_text(m#>'{access,sites}') x;
    end loop;
  end loop;
  return new;
end $$;
revoke all on function source_private.sync_directory() from public,anon,authenticated,service_role;
create trigger source_directory after insert or update of document on public.agency_documents
  for each row execute function source_private.sync_directory();
-- Backfill through the same trigger without changing the directory version.
update public.agency_documents set document=document where id='agency';

-- Only the API can supply an actor. Its value comes from the verified CMS
-- session. The database checks the current grants again on every operation.
create function public.source_cms(
  ws text, website text, actor_id text, session_nonce text, operation text, input jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  scope source_private.sites%rowtype;
  item jsonb; result jsonb; new_revision uuid; size_bytes bigint; item_count bigint;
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
    insert into source_private.checkpoints(workspace,site,revision,actor,collections,records)
      select ws,website,new_revision,actor_id,scope.collections,coalesce(jsonb_agg(jsonb_build_object(
        'collection',r.collection,'id',r.id,'values',case when r.collection='redirect-rules'
        then r.payload->'values' else r.payload->'liveValues' end)),'[]'::jsonb)
      from source_private.records r where r.workspace=ws and r.site=website
        and (r.collection='redirect-rules' or jsonb_typeof(r.payload->'liveValues')='object');
  end if;
  update source_private.sites set generation=generation+1,revision=new_revision,deletions=input->'deletions'
    where workspace=ws and slug=website;
  return jsonb_build_object('generation',scope.generation+1,'revision',new_revision);
end $$;
revoke all on function public.source_cms(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_cms(text,text,text,text,text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
