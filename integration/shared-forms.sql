-- Anonymous intake, private reads, caps and isolation, as the API's own role.
do $$
declare t text;
begin
  if has_table_privilege('service_role','source_private.form_submissions','select')
     or has_table_privilege('anon','source_private.form_submissions','insert') then
    raise exception 'Direct access to submissions';
  end if;
  foreach t in array array['source_form_submit(text,text,jsonb)','source_forms(text,text,text,text,text,jsonb)'] loop
    if has_function_privilege('anon','public.' || t,'execute') or has_function_privilege('authenticated','public.' || t,'execute')
       or not has_function_privilege('service_role','public.' || t,'execute') then
      raise exception 'Wrong grants on %', t;
    end if;
  end loop;
end $$;

create function pg_temp.entry(id text, form text, receipt text, extra jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('id',id,'receipt',receipt,'record',jsonb_build_object('id',id,'publishStatus','not_published',
    'createdAt','2026-12-01T10:00:00.000Z','modifiedAt','2026-12-01T10:00:00.000Z','liveValues',null,
    'values',jsonb_build_object('form',form,'submissionId',receipt,'unread','yes','submittedBy','Private name','email','') || extra));
$$;
create function pg_temp.refused(command text, code text) returns void language plpgsql as $$
begin
  begin
    execute command;
  exception when others then
    if sqlstate<>code then raise exception 'Expected % from %, got % %', code, command, sqlstate, sqlerrm; end if;
    return;
  end;
  raise exception 'Expected % from %', code, command;
end $$;
grant execute on function pg_temp.entry(text,text,text,jsonb), pg_temp.refused(text,text) to service_role;

begin;
set local role service_role;
do $$
declare x jsonb; i int;
begin
  if public.source_form_submit('one','main','{"id":"a","receipt":"r1"}')<>'missing' or
     public.source_form_submit('one','main',pg_temp.entry('a','contact','r1'))<>'created' or
     public.source_form_submit('one','main',pg_temp.entry('a','contact','r1'))<>'duplicate' or
     public.source_form_submit('one','main','{"id":"a","receipt":"r1"}')<>'duplicate' or
     public.source_form_submit('one','main',pg_temp.entry('a','contact','r2'))<>'conflict' or
     public.source_form_submit('two','main','{"id":"a","receipt":"r1"}')<>'missing' then
    raise exception 'Wrong receipt';
  end if;
  perform pg_temp.refused($q$select public.source_form_submit('one','missing','{"id":"a","receipt":"r1"}')$q$,'PT404');
  perform pg_temp.refused($q$select public.source_forms('one','main',null,null,'list','{}')$q$,'PT403');
  perform pg_temp.refused($q$select public.source_forms('one','main','editor','old','list','{}')$q$,'PT403');
  perform pg_temp.refused($q$select public.source_forms('one','hidden','editor','ok','list','{}')$q$,'PT403');
  perform pg_temp.refused($q$select public.source_forms('two','main','editor','ok','get','{"ids":["a"]}')$q$,'PT403');
  perform pg_temp.refused($q$select public.source_forms('one','main','editor','ok','delete','{"id":"a"}')$q$,'PT403');
  perform pg_temp.refused($q$select public.source_forms('one','main','editor','ok','usage','{}')$q$,'PT403');
  perform pg_temp.refused($q$select public.source_forms('one','main','owner',null,'export','{}')$q$,'PT403');
  if public.source_forms('one','main','editor','ok','list','{"keys":["submittedBy"],"search":"PRIVATE"}')->>'total'<>'1' or
     public.source_forms('one','main','editor','ok','list','{"keys":["submittedBy"],"search":"absent"}')->>'total'<>'0' or
     public.source_forms('two','main','owner',null,'list','{}')<>'{"records":[],"total":0}' or
     public.source_forms('two','main','owner',null,'delete','{"id":"a"}')<>'false' then
    raise exception 'Wrong inbox';
  end if;
  x := public.source_forms('one','main','editor','ok','mark_read','{"id":"a"}');
  if x#>>'{records,0,values,unread}'<>'' or public.source_forms('one','main','owner',null,'count','{"unread":true}')<>'0' then
    raise exception 'Not acknowledged';
  end if;
  perform pg_temp.refused($q$select public.source_forms('one','main','owner',null,'delete','{"id":"a","expected":"old"}')$q$,'PT409');

  -- 32 invented names, one of them defined later. Then the shared group.
  for i in 1..32 loop
    perform public.source_form_submit('one','blog',pg_temp.entry('n' || i,'custom-n' || i,'r') || '{"undefined":true}');
  end loop;
  perform public.source_form_submit('one','blog',pg_temp.entry('late','custom-late','r') || '{"undefined":true}');
  perform public.source_form_submit('one','blog',pg_temp.entry('again','custom-n4','r') || '{"undefined":true}');
  perform public.source_form_submit('one','blog',pg_temp.entry('known','custom-known','r'));
  perform public.source_form_submit('one','blog',pg_temp.entry('room','custom-room','r') || '{"undefined":true,"defined":["custom-n1"]}');
  x := public.source_forms('one','blog','owner',null,'get','{"ids":["late","again","known","room"]}');
  if (select jsonb_object_agg(r->>'id',r#>>'{values,form}') from jsonb_array_elements(x->'records') r) <>
     '{"late":"custom-other-forms","again":"custom-n4","known":"custom-known","room":"custom-room"}' or
     x::text not like '%"originalForm": "custom-late"%' then
    raise exception 'Wrong grouping %', x;
  end if;
  if jsonb_array_length(public.source_forms('one','blog','owner',null,'seen','{}'))<>35 or
     public.source_forms('one','blog','owner',null,'usage','{}')->>'submissions'<>'36' then
    raise exception 'Wrong totals';
  end if;
end $$;
reset role;
-- The cap refuses new entries, still answers a retry and removes nothing.
insert into source_private.form_submissions(workspace,site,id,payload)
  select 'one','main','bulk' || n, pg_temp.entry('bulk' || n,'contact','r')->'record' from generate_series(1,9999) n;
do $$
begin
  perform pg_temp.refused($q$select public.source_form_submit('one','main',pg_temp.entry('full','contact','r'))$q$,'PT413');
  perform pg_temp.refused($q$select public.source_forms('one','main','owner',null,'import',jsonb_build_object('rows',jsonb_build_array(pg_temp.entry('full','contact','r')->'record')))$q$,'PT413');
  if public.source_form_submit('one','main',pg_temp.entry('a','contact','r1'))<>'duplicate' or
     public.source_form_submit('two','main',pg_temp.entry('full','contact','r'))<>'created' or
     public.source_forms('one','main','owner',null,'count','{}')<>'10000' then
    raise exception 'Cap changed stored submissions';
  end if;
end $$;
-- A site taken out of the directory stops receiving, and keeps its entries.
update public.agency_documents set document=document #- '{workspaces,1}' where id='agency';
select pg_temp.refused($q$select public.source_form_submit('two','main',pg_temp.entry('late','contact','r'))$q$,'PT404');
rollback;
