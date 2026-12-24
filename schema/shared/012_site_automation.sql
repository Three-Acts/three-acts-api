-- Commit an event and its selected actions together with the operation that
-- caused it. The operator's destination, secret and rule definitions stay in
-- server configuration. Browser clients can receive only the activity view.
begin;
create table if not exists source_private.automation_events (
  id uuid primary key default gen_random_uuid(),
  workspace text not null, site text not null,
  event text not null check (event in ('form.submitted','account.created','order.paid','subscription.active','subscription.revoked')),
  source_id text not null,
  destination text not null default '', label text, binding text,
  state text not null default 'received' check (state in ('received','pending','failed','delivered')),
  created_at timestamptz not null default now(),
  payload jsonb, attempts integer not null default 0, due timestamptz not null default now(),
  lease uuid, replayed_by text, replay_start integer not null default 0,
  foreign key(workspace,site) references source_private.sites(workspace,slug),
  unique (workspace,site,event,source_id,destination),
  check ((state='received')=(destination=''))
);
alter table source_private.automation_events enable row level security;
revoke all on source_private.automation_events from public,anon,authenticated,service_role;
create index if not exists automation_recent on source_private.automation_events(workspace,site,created_at desc,id);
create index if not exists automation_ready on source_private.automation_events(workspace,site,due) where state='pending';
create index if not exists automation_expiry on source_private.automation_events(workspace,site,created_at) where payload is not null;

create or replace function source_private.capture_event(ws text, website text, kind text, origin_id text, details jsonb, routes jsonb)
returns void language plpgsql set search_path='' as $$
declare rule jsonb; selected jsonb;
begin
  insert into source_private.automation_events(workspace,site,event,source_id)
    values(ws,website,kind,origin_id) on conflict do nothing;
  -- A retry cannot create deliveries under a new configuration.
  if not found then return; end if;
  for rule in select value from jsonb_array_elements(routes) loop
    if rule->>'when'='marketing' and coalesce(details->>'marketingConsent','')<>'yes'
        and coalesce(details->>'marketingOptIn','')<>'true' then continue; end if;
    if rule->>'when'='reply' and coalesce(details->>'replyConsent','')<>'yes' then continue; end if;
    if rule->>'when'='shipping-address' and coalesce(btrim(details->>'shippingAddress'),'')='' then continue; end if;
    select coalesce(jsonb_object_agg(key,value),'{}') into selected from jsonb_each(details)
      where rule->'fields' ? key;
    insert into source_private.automation_events(workspace,site,event,source_id,destination,label,binding,state,payload)
      values(ws,website,kind,origin_id,rule->>'id',rule->>'label',rule->>'binding',
        case when rule ? 'binding' then 'pending' else 'failed' end,
        case when rule ? 'binding' then selected end);
  end loop;
end $$;
revoke all on function source_private.capture_event(text,text,text,text,jsonb,jsonb) from public,anon,authenticated,service_role;

-- The import and inbox paths never use this wrapper. A receipt check or
-- repeated submission never schedules an action.
create or replace function public.source_form_submit_notify(ws text,website text,input jsonb,routes jsonb)
returns text language plpgsql security definer set search_path='' as $$
declare result text; details jsonb; answers jsonb;
begin
  result := public.source_form_submit(ws,website,input);
  if result='created' then
    details := input#>'{record,values}';
    if nullif(details->>'customFields','') is not null then
      select jsonb_object_agg('answer.'||(item->>'key'),item->'value') into answers
        from jsonb_array_elements((details->>'customFields')::jsonb->'fields') item;
    end if;
    perform source_private.capture_event(ws,website,'form.submitted',input->>'id',
      (details - 'customFields' - 'submissionId' - 'attachment' - 'briefName') || coalesce(answers,'{}'), routes);
  end if;
  return result;
end $$;
revoke all on function public.source_form_submit_notify(text,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.source_form_submit_notify(text,text,jsonb,jsonb) to service_role;

-- Only actual registrations and the first successful live settlement qualify.
-- Check and lock the attempt before calling the existing settlement function so
-- a callback for an order paid before opt-in cannot create a new notification.
create or replace function public.source_shop_notify(ws text,website text,actor_id text,session_nonce text,
  operation text,input jsonb,routes jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; shop text; args jsonb:=input->'arguments'; before_status text; details jsonb;
begin
  if operation is distinct from 'call' or coalesce(input->>'name','') not in ('register_shop_customer','finance_settle_checkout') then
    raise sqlstate 'PT403' using message='Operation denied';
  end if;
  if input->>'name'='finance_settle_checkout' and args->>'p_status'='paid' then
    shop:=source_private.shop_schema(ws,website,actor_id,session_nonce);
    execute format('select status from %I.finance_checkout_attempts where id=$1 and site_key=$2 for update',shop)
      into before_status using (args->>'p_id')::uuid, ws||'/'||website;
  end if;
  result:=public.source_shop(ws,website,actor_id,session_nonce,operation,input);
  if input->>'name'='register_shop_customer' then
    perform source_private.capture_event(ws,website,'account.created',result->>'data',
      jsonb_build_object('name',args->'customer_name','email',args->'account_email',
        'marketingOptIn',args->'customer_marketing_opt_in'),routes);
  elsif before_status in ('reserved','pending') and result#>>'{data,status}'='paid'
    and result#>>'{data,mode}'='live' and result#>>'{data,late_payment_at}' is null then
    execute format($order$
      select jsonb_build_object('orderNumber',order_number,'customerName',customer_name,'customerEmail',customer_email,
        'total',total,'currency',currency,'itemCount',item_count,'shippingName',shipping_name,'shippingAddress',shipping_address,
        'shippingCity',shipping_city,'shippingPostalCode',shipping_postal_code,'shippingCountry',shipping_country)
      from %I.orders where payment_attempt_id=$1 and payment_status='paid' and test_payment=false
    $order$,shop) into details using (args->>'p_id')::uuid;
    if details is not null then
      perform source_private.capture_event(ws,website,'order.paid',args->>'p_id',details,routes);
    end if;
  end if;
  return result;
end $$;
revoke all on function public.source_shop_notify(text,text,text,text,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.source_shop_notify(text,text,text,text,text,jsonb,jsonb) to service_role;

-- The billing ledger already has unique verified event IDs. Keep subscription
-- data separate from the activity shown to workspace administrators.
create or replace function source_private.subscription_activity() returns trigger language plpgsql set search_path='' as $$
begin
  perform source_private.capture_event(new.workspace,new.site,'subscription.'||new.status,new.event_id,'{}','[]');
  return new;
end $$;
revoke all on function source_private.subscription_activity() from public,anon,authenticated,service_role;
create or replace trigger subscription_activity after insert on source_private.member_subscription_events
  for each row execute function source_private.subscription_activity();

create or replace function public.source_automation(ws text,website text,actor_id text,session_nonce text,operation text,input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; platform boolean; manager boolean;
begin
  -- Re-check the selected active site, project, staff session and permissions.
  perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
  if operation in ('history','retry') then
    select p.agency_role in ('owner','admin'), m.role='admin' into platform, manager
      from source_private.people p left join source_private.members m on m.person=p.id and m.workspace=ws
      where p.id=actor_id;
    if platform is not true and (operation='retry' or manager is not true) then
      raise sqlstate 'PT403' using message='Administrator required';
    end if;
    if operation='history' then
      select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id',id,'event',event,'status',state,'direction',case when destination='' then 'in' else 'out' end,
        'label',label,'createdAt',created_at,'attempts',attempts)) order by created_at desc,id),'[]')
        into result from (
          select id,event,state,destination,label,created_at,attempts from source_private.automation_events
          where workspace=ws and site=website order by created_at desc,id limit 100
        ) recent;
      return result;
    end if;
    -- One additional series per permanent failure, via agency staff only.
    update source_private.automation_events set state='pending',due=now(),replayed_by=actor_id,replay_start=attempts
      where workspace=ws and site=website and id=(input->>'id')::uuid and state='failed'
        and replayed_by is null and payload is not null and created_at > now()-interval '30 days'
        and input->'bindings'->>destination=binding;
    if not found then raise sqlstate 'PT409' using message='Delivery is not retryable'; end if;
    return 'true';
  end if;
  if actor_id is not null then raise sqlstate 'PT403' using message='Operation denied'; end if;

  if operation='claim' then
    -- A lost worker cannot leave a delivery permanently in flight. Failed
    -- payloads age out independently of the small, non-sensitive history.
    update source_private.automation_events set state='failed',payload=null,lease=null
      where workspace=ws and site=website and payload is not null and created_at <= now()-interval '30 days';
    update source_private.automation_events set state='failed',lease=null
      where workspace=ws and site=website and state='pending' and due<=now()
        and attempts >= replay_start+5;
    with ready as (
      select id from source_private.automation_events
      where workspace=ws and site=website and state='pending' and due<=now()
      order by due,id limit 8 for update skip locked
    ), claimed as (
      update source_private.automation_events e
        set lease=gen_random_uuid(), due=now()+interval '1 minute', attempts=attempts+1
        from ready where e.id=ready.id
        returning e.id,e.event,e.destination,e.binding,e.lease,e.payload,e.created_at
    )
    select coalesce(jsonb_agg(jsonb_build_object('id',id,'event',event,'lease',lease,
      'destination',destination,'binding',binding,'payload',payload,'createdAt',created_at)),'[]') into result from claimed;
    return result;
  elsif operation='finish' then
    update source_private.automation_events set
      state=case when input->>'outcome'='delivered' then 'delivered'
        when input->>'outcome'='blocked' or attempts >= replay_start+5 then 'failed'
        else 'pending' end,
      payload=case when input->>'outcome'='delivered' then null else payload end,
      due=now()+make_interval(mins=>(array[1,5,15,60,60])[attempts-replay_start]),lease=null
      where workspace=ws and site=website and state='pending' and id=(input->>'id')::uuid
        and lease=(input->>'lease')::uuid;
    return to_jsonb(found);
  end if;
  raise sqlstate 'PT403' using message='Operation denied';
end $$;
revoke all on function public.source_automation(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_automation(text,text,text,text,text,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
