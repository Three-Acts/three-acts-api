-- Private form submissions for shared sites, outside the content snapshot and
-- its 3,000 record / 8 MiB limit. Apply once after 004_staging.sql.
begin;
create table source_private.form_submissions (
  workspace text not null, site text not null, id text not null,
  payload jsonb not null check (jsonb_typeof(payload)='object' and payload->>'id'=id
    and jsonb_typeof(payload->'values')='object' and octet_length(payload::text)<=131072),
  -- An attached PDF. Never part of a record returned by list or get.
  brief text check (octet_length(brief)<=700000),
  -- The form had no stored definition when this was received.
  undefined_form boolean not null default false,
  form text not null generated always as (payload#>>'{values,form}') stored,
  receipt text not null generated always as (payload#>>'{values,submissionId}') stored,
  unread boolean not null generated always as (coalesce(payload#>>'{values,unread}','')='yes') stored,
  created_at text not null generated always as (payload->>'createdAt') stored,
  primary key (workspace,site,id),
  foreign key (workspace,site) references source_private.sites(workspace,slug)
);
create index site_submissions on source_private.form_submissions(workspace,site,form,created_at);
alter table source_private.form_submissions enable row level security;
revoke all on source_private.form_submissions from public, anon, authenticated, service_role;

-- One website, one writer. Independent of the content lock, so a submission
-- never waits for or invalidates an editor's publication.
create function source_private.lock_forms(ws text, website text) returns void
language sql volatile set search_path='' as $$
  select pg_advisory_xact_lock(hashtextextended('source-forms/' || ws || '/' || website, 0));
$$;
revoke all on function source_private.lock_forms(text,text) from public,anon,authenticated,service_role;

-- Public intake. There is no actor. It returns one word and never any stored
-- content. Without a record it only compares a receipt with an earlier attempt.
create function public.source_form_submit(ws text, website text, input jsonb)
returns text language plpgsql security definer set search_path='' as $$
declare
  submission_id text := input->>'id';
  sent_receipt text := input->>'receipt';
  stored text; item jsonb := input->'record'; form_id text;
  is_undefined boolean := coalesce((input->>'undefined')::boolean,false);
begin
  perform public.source_cms(ws,website,null,null,'revision','{}');
  if submission_id is null or sent_receipt is null then
    raise sqlstate 'PT403' using message='Operation denied';
  end if;
  if jsonb_typeof(item) is not distinct from 'object' then
    if item#>>'{values,submissionId}' is distinct from sent_receipt then
      raise sqlstate 'PT403' using message='Operation denied';
    end if;
    perform source_private.lock_forms(ws,website);
  end if;
  select receipt into stored from source_private.form_submissions
    where workspace=ws and site=website and id=submission_id;
  if found then
    return case when stored=sent_receipt then 'duplicate' else 'conflict' end;
  end if;
  if jsonb_typeof(item) is distinct from 'object' then return 'missing'; end if;
  if (select count(*) from source_private.form_submissions where workspace=ws and site=website)>=10000 then
    raise sqlstate 'PT413' using message='Submission limit reached';
  end if;
  form_id := item#>>'{values,form}';
  -- Anyone can invent a form name. After 32 names without a definition, keep
  -- the answers together under one entry and retain the name that was sent.
  if is_undefined and form_id<>'custom-other-forms' and not exists (
      select from source_private.form_submissions where workspace=ws and site=website and form=form_id
    ) and (
      select count(distinct form) from source_private.form_submissions
      where workspace=ws and site=website and undefined_form and form<>'custom-other-forms'
        and not coalesce(input->'defined','[]') ? form
    )>=32 then
    item := jsonb_set(jsonb_set(item,'{values,originalForm}',to_jsonb(form_id)),'{values,form}','"custom-other-forms"');
  end if;
  insert into source_private.form_submissions(workspace,site,id,payload,brief,undefined_form)
    values(ws,website,submission_id,item,input->>'brief',is_undefined);
  return 'created';
end $$;
revoke all on function public.source_form_submit(text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_form_submit(text,text,jsonb) to service_role;

-- The inbox. The API verifies the session and who may read submissions. The
-- database checks the person's current site access again on every call, and
-- requires an administrator to import, delete or read totals.
create function public.source_forms(ws text, website text, actor_id text, session_nonce text,
  operation text, input jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  result jsonb; previous text; descending boolean; sort_key text; term text; incoming bigint;
begin
  if actor_id is null then raise sqlstate 'PT403' using message='Editor required'; end if;
  perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
  if operation in ('delete','import','seen','usage') and not exists (
    select from source_private.people p
    left join source_private.members m on m.workspace=ws and m.person=p.id
    where p.id=actor_id and (p.agency_role in ('owner','admin') or m.role='admin')
  ) then raise sqlstate 'PT403' using message='Administrator required'; end if;

  if operation='list' then
    term := lower(coalesce(input->>'search',''));
    sort_key := coalesce(input->>'sortKey','modifiedAt');
    descending := (input->>'sortDirection') is distinct from 'asc';
    with matching as (
      select f.id, f.payload, case when sort_key in ('id','publishStatus','createdAt','modifiedAt')
          then f.payload->sort_key else f.payload->'values'->sort_key end as v
      from source_private.form_submissions f
      where f.workspace=ws and f.site=website
        and (input->>'publishStatus' is null or f.payload->>'publishStatus'=input->>'publishStatus')
        and (term='' or exists (select from jsonb_array_elements_text(input->'keys') k
          where strpos(lower(f.payload->'values'->>k),term)>0))
    ), keyed as (
      select id, payload, case when jsonb_typeof(v)='number' then (v#>>'{}')::numeric end as n, lower(v#>>'{}') as t
      from matching
    ), page as (
      select payload, row_number() over (order by
        case when not descending then n end nulls first, case when descending then n end desc nulls last,
        case when not descending then t end nulls first, case when descending then t end desc nulls last, id) as position
      from keyed order by position
      offset greatest(coalesce((input->>'offset')::int,0),0)
      limit least(greatest(coalesce((input->>'limit')::int,200),0),200)
    )
    select jsonb_build_object(
      'records',coalesce((select jsonb_agg(payload order by position) from page),'[]'),
      'total',(select count(*) from matching)) into result;
    return result;
  elsif operation='count' then
    select to_jsonb(count(*)) into result from source_private.form_submissions
      where workspace=ws and site=website
        and (coalesce((input->>'unread')::boolean,false)=false or unread)
        and (input->>'publishStatus' is null or payload->>'publishStatus'=input->>'publishStatus');
    return result;
  elsif operation='get' then
    select jsonb_build_object('records',coalesce(jsonb_agg(payload order by id),'[]')) into result
      from source_private.form_submissions
      where workspace=ws and site=website and id in (select jsonb_array_elements_text(input->'ids'));
    return result;
  elsif operation='brief' then
    select jsonb_build_object('name',payload#>>'{values,briefName}','data',brief) into result
      from source_private.form_submissions
      where workspace=ws and site=website and id=input->>'id' and form='inquiry' and brief is not null;
    return jsonb_build_object('brief',result);
  elsif operation='mark_read' then
    update source_private.form_submissions set payload=payload || jsonb_build_object(
      'values',payload->'values' || '{"unread":""}'::jsonb,
      'modifiedAt',to_char(greatest(clock_timestamp(),(payload->>'modifiedAt')::timestamptz + interval '1 millisecond')
        at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      where workspace=ws and site=website and id=input->>'id' and unread;
    select jsonb_build_object('records',coalesce(jsonb_agg(payload),'[]')) into result
      from source_private.form_submissions where workspace=ws and site=website and id=input->>'id';
    return result;
  elsif operation='delete' then
    select payload->>'modifiedAt' into previous from source_private.form_submissions
      where workspace=ws and site=website and id=input->>'id' for update;
    if not found then return 'false'; end if;
    if input->>'expected' is not null and previous is distinct from input->>'expected' then
      raise sqlstate 'PT409' using message='Submission changed';
    end if;
    delete from source_private.form_submissions where workspace=ws and site=website and id=input->>'id';
    return 'true';
  elsif operation='import' then
    perform source_private.lock_forms(ws,website);
    incoming := jsonb_array_length(input->'rows');
    if (select count(*) from source_private.form_submissions where workspace=ws and site=website)+incoming>10000 then
      raise sqlstate 'PT413' using message='Submission limit reached';
    end if;
    if exists (select from source_private.form_submissions f join jsonb_array_elements(input->'rows') x
        on f.id=x->>'id' where f.workspace=ws and f.site=website) then
      raise sqlstate 'PT409' using message='Submission already exists';
    end if;
    insert into source_private.form_submissions(workspace,site,id,payload)
      select ws,website,x->>'id',x from jsonb_array_elements(input->'rows') x;
    return to_jsonb(incoming);
  elsif operation='seen' then
    select coalesce(jsonb_agg(jsonb_build_object('id',form,'count',n,'lastAt',last_at) order by last_at desc,form),'[]') into result
      from (select form,count(*) as n,max(created_at) as last_at from source_private.form_submissions
        where workspace=ws and site=website group by form) forms;
    return result;
  elsif operation='usage' then
    -- The same measure source_cms applies before it refuses a write.
    select jsonb_build_object('records',count(r.id),
      'bytes',coalesce(sum(octet_length(r.payload::text)),0)+octet_length(s.deletions::text),
      'submissions',(select count(*) from source_private.form_submissions f where f.workspace=ws and f.site=website))
      into result from source_private.sites s
      left join source_private.records r on r.workspace=s.workspace and r.site=s.slug
      where s.workspace=ws and s.slug=website group by s.workspace,s.slug;
    return result;
  end if;
  raise sqlstate 'PT403' using message='Operation denied';
end $$;
revoke all on function public.source_forms(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_forms(text,text,text,text,text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
