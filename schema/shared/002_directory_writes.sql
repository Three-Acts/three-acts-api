-- Upgrade projects that already installed 001. The same function is included
-- in fresh installs. Replacing the function preserves the trigger and all data.
begin;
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
commit;
