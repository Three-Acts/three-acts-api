-- What each version is, staging versions, one whole version for a restore, and
-- the checks on saved values when a field changes. Everything is rolled back.
create function pg_temp.refused(command text, message text, field text default '') returns void language plpgsql as $$
declare said text; detail text;
begin
  begin
    execute command;
  exception when sqlstate 'PT409' or sqlstate 'PT403' or sqlstate 'PT404' or check_violation then
    get stacked diagnostics said=message_text, detail=pg_exception_detail;
    if said not like message or detail not like field then raise exception 'Expected % (%) from %, got % (%)', message, field, command, said, detail; end if;
    return;
  end;
  raise exception 'Expected % from %', message, command;
end $$;
-- Replaces the fields of the collection on two/main, as saving the agency directory does.
create function pg_temp.fields(fields jsonb) returns void language sql as $$
  update public.agency_documents set document=jsonb_set(document,'{workspaces,1,sites,0,collections}',
    jsonb_build_array(jsonb_build_object('id','custom-people','label','People','fields',fields))) where id='agency';
$$;
create function pg_temp.save(input jsonb) returns jsonb language sql as $$
  select public.source_cms('two','main','owner',null,'commit',jsonb_build_object('generation',s.generation,'collections',s.collections,
    'put','[]'::jsonb,'remove','[]'::jsonb,'deletions','[]'::jsonb,'publish',false) || input)
  from source_private.sites s where workspace='two' and slug='main';
$$;
create function pg_temp.person(id text, saved jsonb, live jsonb) returns jsonb language sql as $$
  select jsonb_build_object('put',jsonb_build_array(jsonb_build_object('collection','custom-people','record',
    jsonb_build_object('id',id,'values',saved,'liveValues',live,'publishStatus','draft'))));
$$;
create function pg_temp.history(input jsonb) returns jsonb language sql as $$
  select public.source_history('two','main','owner',null,'history',input);
$$;

begin;
do $$
declare
  bio jsonb := '{"key":"bio","label":"Bio","type":"textarea"}';
  photo jsonb := '{"key":"photo","label":"Photo","type":"image"}';
  short jsonb := bio || '{"type":"text"}';
  required jsonb := '{"required":true}';
  empty jsonb;
begin
  if public.source_schema_guard() is distinct from 8 then raise exception 'The API would refuse this database'; end if;
  perform pg_temp.fields(jsonb_build_array(bio,photo));

  -- No items: everything goes.
  perform pg_temp.fields(jsonb_build_array(short || required,photo || required));
  perform pg_temp.fields(jsonb_build_array(bio,photo));

  -- Paragraphs count in the saved text and in the live text.
  perform pg_temp.save(pg_temp.person('a',E'{"bio":"One\\nTwo","photo":"/a.webp"}','null'));
  perform pg_temp.refused(format('select pg_temp.fields(%L)',jsonb_build_array(short,photo)),'Text has paragraphs','Bio');
  perform pg_temp.save(pg_temp.person('a','{"bio":"One","photo":"/a.webp"}',E'{"bio":"One\\r\\nTwo","photo":"/a.webp"}'));
  perform pg_temp.refused(format('select pg_temp.fields(%L)',jsonb_build_array(short,photo)),'Text has paragraphs','Bio');
  perform pg_temp.save(pg_temp.person('a','{"bio":"One","photo":"/a.webp"}','{"bio":"One","photo":"/a.webp"}'));
  perform pg_temp.fields(jsonb_build_array(short,photo));
  -- Help text and the way back never look at values.
  perform pg_temp.fields(jsonb_build_array(bio || '{"helpText":"Two sentences."}',photo));

  -- Null, missing, an empty text and an empty list are empty, in saved or live values.
  foreach empty in array array['{"photo":null}','{}','{"photo":""}','{"photo":"[]"}']::jsonb[] loop
    perform pg_temp.save(pg_temp.person('b',empty || '{"bio":"B"}','null'));
    perform pg_temp.refused(format('select pg_temp.fields(%L)',jsonb_build_array(bio,photo || required)),'Field is empty','Photo');
    perform pg_temp.save(pg_temp.person('b','{"bio":"B","photo":"/b.webp"}',empty || '{"bio":"B"}'));
    perform pg_temp.refused(format('select pg_temp.fields(%L)',jsonb_build_array(bio,photo || required)),'Field is empty','Photo');
  end loop;
  -- So is a field that comes in as required.
  perform pg_temp.refused(format('select pg_temp.fields(%L)',jsonb_build_array(bio,photo,'{"key":"role","label":"Role","type":"text","required":true}'::jsonb)),'Field is empty','Role');
  -- An item that isn't live has no live value to fill in. False and 0 are values.
  perform pg_temp.save(pg_temp.person('b','{"bio":false,"photo":0}','null'));
  perform pg_temp.fields(jsonb_build_array(bio || required,photo || required));
  -- A field that is already required isn't checked again, and it can stop being required.
  perform pg_temp.save(pg_temp.person('b','{"bio":"","photo":""}','null'));
  perform pg_temp.fields(jsonb_build_array(bio || required || '{"label":"About"}',photo));

  -- An empty list of references doesn't hold a field back either.
  perform pg_temp.save(pg_temp.person('a','{"bio":"A","photo":"[]"}','{"bio":"A","photo":""}'));
  perform pg_temp.fields(jsonb_build_array(bio));
  if exists (select from source_private.records where site='main' and workspace='two' and payload::text like '%photo%') then
    raise exception 'A removed field left its values';
  end if;
  perform pg_temp.refused($q$select pg_temp.fields('[]')$q$,'Field still has values');
end $$;
rollback;

begin;
do $$
declare
  first jsonb; staged uuid := gen_random_uuid(); preview uuid := gen_random_uuid(); restored jsonb; x jsonb; versions jsonb;
  rule jsonb := '{"collection":"redirect-rules","record":{"id":"r","values":{"sourcePath":"/a"},"liveValues":null}}';
begin
  perform pg_temp.fields('[]');
  if pg_temp.history('{}')<>'{"versions":[]}' then raise exception 'Unexpected versions'; end if;
  first := pg_temp.save(pg_temp.person('a','{"title":"Draft"}','{"title":"Live"}') || '{"publish":true}');
  if first->>'publishedAt' is null or pg_temp.save('{}')->>'publishedAt' is not null then raise exception 'Wrong publication time'; end if;
  perform pg_temp.save(jsonb_build_object('put',jsonb_build_array(rule)));

  -- A reviewed staging build is a version, with what the snapshot leaves out. A private preview isn't.
  select jsonb_build_object('site','two/main','revision',staged,'redirects','[]'::jsonb,'collections',
    '{"custom-people":[{"id":"a","values":{"title":"Staged"},"modifiedAt":"x"}],"products":[{"id":"p","values":{"title":"Cup"}}]}'::jsonb) into x;
  perform public.source_staging('two','main','owner',null,'stage',jsonb_build_object('generation',generation,'collections',collections,
    'snapshot',x || jsonb_build_object('revision',preview,'preview',true))) from source_private.sites where workspace='two' and slug='main';
  perform public.source_staging('two','main','owner',null,'stage',jsonb_build_object('generation',generation,'collections',collections,
    'snapshot',x)) from source_private.sites where workspace='two' and slug='main';

  versions := pg_temp.history('{}')->'versions';
  if jsonb_path_query_array(versions,'$[*].event')<>'["staging","production"]' or versions#>>'{0,revision}'<>staged::text
    or jsonb_path_query_array(versions,'$[*].itemCount')<>'[2,1]' or jsonb_path_query_array(versions,'$[*].restoredFrom')<>'[null,null]' then
    raise exception 'Wrong versions %', versions;
  end if;
  x := pg_temp.history(jsonb_build_object('revision',staged,'whole',true));
  if not x->'records' @> '[{"collection":"custom-people","id":"a","values":{"title":"Staged"}},{"collection":"redirect-rules","id":"r","values":{"sourcePath":"/a"}}]'
    or x->>'latest'<>first->>'revision' then raise exception 'Wrong staging version %', x; end if;

  -- A restore names the version it brought back. Only a restore can.
  restored := pg_temp.save(jsonb_build_object('publish',true,'event','restored','restoredFrom',first->'revision'));
  versions := pg_temp.history('{"limit":1}')->'versions';
  if versions#>>'{0,event}'<>'restored' or versions#>'{0,publishedAt}'<>restored->'publishedAt' or versions#>'{0,restoredFrom}'<>first->'publishedAt' then
    raise exception 'Wrong restore %', versions;
  end if;
  if pg_temp.history(jsonb_build_object('revision',staged,'whole',true))->'latest'<>restored->'revision' then raise exception 'Wrong newest version'; end if;
  perform pg_temp.refused($q$select pg_temp.save('{"publish":true,"event":"restored"}')$q$,'%checkpoints_check%','%');
  perform pg_temp.refused($q$select pg_temp.save('{"publish":true,"event":"other"}')$q$,'%checkpoints_event_check%','%');
  perform pg_temp.save('{"publish":true,"event":"automatic"}');

  -- Another site's version stays out of reach, for reading and as the source of a restore.
  perform pg_temp.refused(format($q$select public.source_history('one','main','owner',null,'history',%L)$q$,jsonb_build_object('revision',staged,'whole',true)),'Version unavailable');
  perform pg_temp.refused(format($q$select public.source_history('one','main','editor','ok','history',%L)$q$,jsonb_build_object('revision',staged,'whole',true)),'Administrator required');
end $$;
-- Listing versions reads the stored count, never the content.
do $$
begin
  if (select attgenerated from pg_attribute where attrelid='source_private.checkpoints'::regclass and attname='item_count')<>'s' then
    raise exception 'The item count is not stored';
  end if;
end $$;
rollback;
\echo Passed version events, staging versions, whole versions and checks on saved values
