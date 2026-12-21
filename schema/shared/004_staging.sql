-- Shared staging is a private, independent copy of the last reviewed snapshot.
begin;
create table source_private.staging (
  workspace text not null, site text not null, snapshot jsonb not null,
  staged_at timestamptz not null default now(), actor text not null,
  primary key (workspace,site),
  foreign key (workspace,site) references source_private.sites(workspace,slug)
);
alter table source_private.staging enable row level security;
revoke all on source_private.staging from public, anon, authenticated, service_role;

create function public.source_staging(ws text, website text, actor_id text, session_nonce text,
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
revoke all on function public.source_staging(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_staging(text,text,text,text,text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
