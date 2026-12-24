-- Keep the fixture unchanged for the remaining tests.
begin;
set local role service_role;
do $$
declare
  change jsonb; page jsonb; state jsonb;
begin
  select jsonb_build_object('collections','[]'::jsonb,'generation',0,'publish',true,
    'deletions','[]'::jsonb,'remove','[]'::jsonb,'put',jsonb_agg(jsonb_build_object(
      'collection','custom-events','record',jsonb_build_object(
        'id',lpad(n::text,5,'0'),'publishStatus','draft','createdAt','2026-01-01T00:00:00Z',
        'values',jsonb_build_object('text','unpublished'),
        'liveValues',jsonb_build_object('text',repeat('x',3000))))))
    into change from generate_series(1,3100) n;
  perform public.source_cms('one','main','editor','ok','commit',change);
  state:=public.source_cms('one','main','editor','ok','read','{"collections":[]}');
  if jsonb_array_length(state#>'{records,custom-events}')<>3100 then raise exception 'Lost records'; end if;
  page:=public.source_cms('one','main',null,null,'read',
    '{"collections":[],"pageCollection":"custom-events","offset":3000,"limit":200}');
  if (page->>'total')::int<>3100 or jsonb_array_length(page->'page')<>100
     or page#>>'{page,0,id}'<>'03001' or page::text like '%unpublished%' then
    raise exception 'Wrong live page';
  end if;
  page:=public.source_cms('one','blog',null,null,'read',
    '{"collections":[],"pageCollection":"custom-events","offset":0,"limit":100}');
  if page is distinct from '{"page":[],"total":0}'::jsonb then raise exception 'Sibling page'; end if;
end $$;
rollback;
\echo Passed more than 3000 records and 8 MiB, isolated live pages and private drafts
