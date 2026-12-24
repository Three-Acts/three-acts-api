-- Live values are deliberately separate from the public build, the publication
-- queue and shop inventory. Only a website that defines a key can serve it.
begin;

create table if not exists source_private.live_values (
  workspace text not null, site text not null,
  key text not null check (length(key) <= 80 and key ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
  label text not null check (length(label) between 1 and 120),
  value jsonb not null,
  permission text check (length(permission) <= 128 and permission ~ '^[a-z][a-z0-9]*([.:-][a-z0-9]+)*$'),
  editable boolean not null default false,
  version bigint not null default 1,
  capacity integer,
  reserved integer not null default 0 check (reserved >= 0),
  check ((capacity is null and reserved = 0) or (capacity is not null and capacity >= reserved)),
  primary key (workspace, site, key),
  foreign key (workspace, site) references source_private.sites(workspace, slug)
);

-- Keep released requests as receipts. A delayed reserve cannot resurrect a
-- cancelled reservation. A replacement account cannot act on the original.
create table if not exists source_private.live_reservations (
  workspace text not null, site text not null, key text not null,
  request_id uuid not null, identity_id uuid not null, quantity integer not null check (quantity > 0),
  reserved_at timestamptz not null default now(), released_at timestamptz, released_by text,
  primary key (workspace, site, key, request_id),
  foreign key (workspace, site, key) references source_private.live_values
);
create index if not exists live_pending on source_private.live_reservations(workspace,site,key,request_id)
  where released_at is null;
alter table source_private.live_values enable row level security;
alter table source_private.live_reservations enable row level security;
revoke all on source_private.live_values, source_private.live_reservations from public, anon, authenticated, service_role;

create or replace function source_private.live_view(item source_private.live_values, managing boolean, agency boolean)
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object('key',item.key,'value',item.value,'available',item.capacity-item.reserved,'version',item.version)
    || case when managing then jsonb_build_object('label',item.label,'editable',item.editable,'capacity',item.capacity) else '{}'::jsonb end
    || case when managing and not agency and (not item.editable or jsonb_typeof(item.value) not in ('number','string','boolean'))
         then '{"value":null,"redacted":true}'::jsonb else '{}'::jsonb end
    || case when agency then jsonb_build_object('permission',item.permission) else '{}'::jsonb end;
$$;
revoke all on function source_private.live_view(source_private.live_values,boolean,boolean) from public, anon, authenticated, service_role;

-- Actor/customer come only from verified sessions, never from input.
create or replace function public.source_live(ws text, website text, actor_id text, customer uuid, session_nonce text, operation text, input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  managing boolean := operation in ('list','definitions','define','edit','reservations','recover');
  agency boolean := false;
  item source_private.live_values%rowtype;
  receipt source_private.live_reservations%rowtype;
  member jsonb;
  qty integer;
  rid uuid;
  next_capacity integer;
  items jsonb;
begin
  perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
  if managing then
    select coalesce(p.agency_role in ('owner','admin'),false) into agency
      from source_private.people p where p.id=actor_id and p.session_version is not distinct from session_nonce;
    if not found or (not agency and (operation not in ('list','edit') or not exists (
      select from source_private.members m where m.person=actor_id and m.workspace=ws and m.role='admin'
    ))) then raise sqlstate 'PT403' using message='Administrator required'; end if;
    if operation in ('list','definitions') then
      select coalesce(jsonb_agg(case when operation='definitions' then source_private.live_view(v,true,true)-'value'
        else source_private.live_view(v,true,agency) end order by v.label,v.key),'[]'::jsonb)
        into items from source_private.live_values v where v.workspace=ws and v.site=website;
      return jsonb_build_object('configured',jsonb_array_length(items)>0,'items',items);
    end if;
  elsif operation is null or operation not in ('read','reserve','release') or actor_id is not null then
    raise sqlstate 'PT403' using message='Unknown operation';
  end if;

  -- Everyone changing a key, including capacity edits, takes the same row
  -- lock. Unrelated keys and ordinary availability reads do not wait.
  if operation='read' then
    select * into item from source_private.live_values where workspace=ws and site=website and key=input->>'key';
  else
    select * into item from source_private.live_values where workspace=ws and site=website and key=input->>'key' for update;
  end if;
  if not found then
    if operation<>'define' then raise sqlstate 'PT404' using message='Unknown key'; end if;
    if (input->>'version')::bigint is distinct from 0 then raise sqlstate 'PT409' using message='Stale'; end if;
    insert into source_private.live_values(workspace,site,key,label,value,permission,editable,capacity)
      values(ws,website,input->>'key',input->>'label',input->'value',input->>'permission',
        (input->>'editable')::boolean,(input->>'capacity')::integer)
      on conflict do nothing returning * into item;
    if not found then raise sqlstate 'PT409' using message='Stale'; end if;
    return source_private.live_view(item,true,true);
  end if;

  -- A suspended or deleted account cannot release its own reservation.
  -- Agency staff can reconcile one receipt at a time without reading
  -- customer details. Locking the item keeps this page and version in sync.
  if operation='reservations' then
    select coalesce(jsonb_agg(jsonb_build_object('requestId',r.request_id,'quantity',r.quantity,
      'reservedAt',r.reserved_at) order by r.request_id),'[]'::jsonb) into items
    from (
      select request_id, quantity, reserved_at from source_private.live_reservations
      where workspace=ws and site=website and key=item.key and released_at is null
        and (input->>'after' is null or request_id>(input->>'after')::uuid)
      order by request_id limit 101
    ) r;
    return jsonb_build_object('key',item.key,'version',item.version,'reservations',items-100,
      'next',case when jsonb_array_length(items)>100 then items#>>'{99,requestId}' end);
  end if;

  if operation in ('define','edit') then
    if item.version is distinct from (input->>'version')::bigint then raise sqlstate 'PT409' using message='Stale'; end if;
    next_capacity := case when input ? 'capacity' then (input->>'capacity')::integer else item.capacity end;
    if operation='edit' and (
        not item.editable or input - array['key','value','capacity','version'] <> '{}'::jsonb
        or (input ? 'capacity' and (item.capacity is null or next_capacity is null))
        or (input ? 'value' and (jsonb_typeof(input->'value') not in ('number','string','boolean')
            or jsonb_typeof(input->'value')<>jsonb_typeof(item.value)))
      ) then raise sqlstate 'PT403' using message='Cannot change definition'; end if;
    if coalesce(next_capacity,0)<item.reserved then raise sqlstate 'PT409' using message='Reserved'; end if;
    update source_private.live_values v set
      label=coalesce(input->>'label',v.label), value=coalesce(input->'value',v.value),
      permission=case when input ? 'permission' then input->>'permission' else v.permission end,
      editable=coalesce((input->>'editable')::boolean,v.editable), capacity=next_capacity, version=v.version+1
    where v.workspace=ws and v.site=website and v.key=item.key returning * into item;
    return source_private.live_view(item,true,agency);
  end if;

  if not managing and (operation<>'read' or item.permission is not null) then
    if customer is null then raise sqlstate 'PT401' using message='Sign in required'; end if;
    member := source_private.member_access(ws,website,customer,session_nonce);
    if member->>'id' is null or member->>'suspended' is distinct from 'false'
       or (item.permission is not null and ((member->'permissions') ? item.permission) is not true)
    then raise sqlstate 'PT403' using message='No access'; end if;
  end if;

  if operation<>'read' then
    qty := (input->>'quantity')::integer;
    rid := (input->>'requestId')::uuid;
    if qty is null or qty<1 or rid is null then raise sqlstate 'PT400' using message='Invalid request'; end if;
    select * into receipt from source_private.live_reservations r
      where r.workspace=ws and r.site=website and r.key=item.key and r.request_id=rid;
    if found then
      if (operation<>'recover' and receipt.identity_id is distinct from (member->>'id')::uuid) or receipt.quantity<>qty
        or (operation='reserve' and receipt.released_at is not null)
      then raise sqlstate 'PT409' using message='Wrong request'; end if;
      if operation in ('release','recover') and receipt.released_at is null then
        if operation='recover' and item.version is distinct from (input->>'version')::bigint
          then raise sqlstate 'PT409' using message='Stale'; end if;
        update source_private.live_reservations r set released_at=now(), released_by=actor_id
          where r.workspace=ws and r.site=website and r.key=item.key and r.request_id=rid;
        update source_private.live_values v set reserved=v.reserved-qty,version=v.version+1
          where v.workspace=ws and v.site=website and v.key=item.key returning * into item;
      end if;
    else
      if operation<>'reserve' then raise sqlstate 'PT409' using message='Wrong request'; end if;
      if item.capacity is null or qty>item.capacity-item.reserved then raise sqlstate 'PT409' using message='Full'; end if;
      insert into source_private.live_reservations(workspace,site,key,request_id,identity_id,quantity)
        values(ws,website,item.key,rid,(member->>'id')::uuid,qty);
      update source_private.live_values v set reserved=v.reserved+qty,version=v.version+1
        where v.workspace=ws and v.site=website and v.key=item.key returning * into item;
    end if;
  end if;
  if operation='recover' then
    return jsonb_build_object('key',item.key,'requestId',rid,'released',true,'version',item.version);
  end if;
  return source_private.live_view(item,false,false);
end $$;
revoke all on function public.source_live(text,text,text,uuid,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.source_live(text,text,text,uuid,text,text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
