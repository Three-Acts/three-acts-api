do $$
begin
  if has_function_privilege('anon','public.source_cms(text,text,text,text,text,jsonb)','execute')
    or has_function_privilege('authenticated','public.source_cms(text,text,text,text,text,jsonb)','execute')
    or has_function_privilege('anon','public.source_history(text,text,text,text,text,jsonb)','execute')
    or has_function_privilege('authenticated','public.source_history(text,text,text,text,text,jsonb)','execute')
    or has_function_privilege('authenticated','public.source_schema_guard()','execute')
    or has_schema_privilege('service_role','source_private','usage') then
    raise exception 'Unexpected privileges';
  end if;
end $$;
set role service_role;
do $$
declare
  args jsonb := '{"collections":[]}';
  cmd jsonb := '{"collections":[],"generation":0,"publish":true,"deletions":[],"remove":[],"put":[
    {"collection":"custom-events","record":{"id":"same","values":{"title":"Draft secret"},"liveValues":{"title":"Live title"},"publishStatus":"draft"}},
    {"collection":"custom-events","record":{"id":"private","values":{"title":"Never live"},"liveValues":null,"publishStatus":"draft"}}]}';
  x jsonb;
begin
  perform public.source_cms('one','blog','editor','ok','read',args);
  perform public.source_cms('one','main','editor','ok','commit',cmd);
  begin
    perform public.source_cms('one','main','editor','ok','commit',cmd);
    raise exception 'Stale commit accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.source_cms('one','main',null,null,'commit',cmd);
    raise exception 'Public commit accepted';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_cms('two','main','editor','ok','read',args);
    raise exception 'Cross-workspace read';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_cms('one','hidden','editor','ok','commit',cmd);
    raise exception 'Sibling write';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_cms('one','main','editor','old','read',args);
    raise exception 'Stale session';
  exception when sqlstate 'PT403' then null; end;
  x:=public.source_cms('one','main',null,null,'read',args);
  if x::text like '%Draft secret%' or x::text like '%Never live%' or x::text not like '%Live title%' then
    raise exception 'Public projection wrong';
  end if;
  x:=public.source_cms('one','main','editor','ok','read',args);
  if x::text not like '%Draft secret%' then raise exception 'Missing private draft'; end if;
  x:=public.source_cms('two','main','owner',null,'read',args);
  if x->'records'<>'{}'::jsonb then raise exception 'Site collision'; end if;
  x:=public.source_cms('two','main','owner',null,'commit',cmd);
  if public.source_schema_guard() is distinct from 8 then raise exception 'Missing database guard'; end if;
  begin
    perform public.source_history('one','main','owner',null,'history',x);
    raise exception 'Access to another site checkpoint';
  exception when sqlstate 'PT404' then null; end;
  begin
    perform public.source_history('one','main',null,null,'history','{}');
    raise exception 'Public checkpoint access';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_history('one','main','editor','ok','history','{}');
    raise exception 'Editor checkpoint access';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_history('one','main','owner','stale','history','{}');
    raise exception 'Stale session checkpoint access';
  exception when sqlstate 'PT403' then null; end;
end $$;
reset role;
update public.agency_documents set document=jsonb_set(document,'{workspaces,0,members}','[]') where id='agency';
do $$
begin
  if (select count(*) from source_private.checkpoints) <> 2 or
      exists(select 1 from source_private.checkpoints where records::text like '%Draft secret%') then
    raise exception 'Checkpoint failed';
  end if;
  begin
    perform public.source_cms('one','main','editor','ok','read','{"collections":[]}');
    raise exception 'Revocation failed';
  exception when sqlstate 'PT403' then null; end;
end $$;

-- Directory writes may retire people and whole workspaces. Preserve records,
-- retire sites, and remove the grants and identities that are no longer present.
begin;
update public.agency_documents
  set document=(document #- '{workspaces,0}') #- '{people,1}'
  where id='agency';
do $$
begin
  if exists(select from source_private.people where id='editor')
     or exists(select from source_private.sites where workspace='one' and active)
     or not exists(select from source_private.sites where workspace='two' and active)
     or not exists(select from source_private.checkpoints where workspace='one') then
    raise exception 'Incorrect directory projection after removal';
  end if;
end $$;
rollback;
