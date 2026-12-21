do $$
begin
  if has_function_privilege('anon','public.source_cms(text,text,text,text,text,jsonb)','execute')
    or has_function_privilege('authenticated','public.source_cms(text,text,text,text,text,jsonb)','execute')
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
  perform public.source_cms('two','main','owner',null,'commit',cmd);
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
