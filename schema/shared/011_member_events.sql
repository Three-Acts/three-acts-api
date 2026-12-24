-- Paid access belongs to a site and an immutable shop identity. No edit to
-- a checkout, an invitation or an email address can act as payment proof.
begin;
create table if not exists source_private.member_purchases (
  workspace text, site text, identity_id uuid not null, attempt_id uuid, product_id uuid,
  role_id text not null,
  primary key (workspace,site,attempt_id,product_id),
  foreign key (workspace,site) references source_private.member_policies
);
create index if not exists member_purchase_identity
  on source_private.member_purchases(workspace,site,identity_id);
create table if not exists source_private.member_subscription_events (
  workspace text, site text, event_id text, subscription_id text not null, revision bigint not null check (revision>0),
  identity_id uuid not null, plan text, role_id text, status text not null, paid_until timestamptz,
  created_at timestamptz not null default now(),
  primary key (workspace,site,event_id),
  unique (workspace,site,subscription_id,revision),
  foreign key (workspace,site) references source_private.member_policies,
  check ((status='active' and paid_until is not null and plan is not null)
    or (status='revoked' and paid_until is null and plan is null and role_id is null))
);
create index if not exists member_subscription_identity
  on source_private.member_subscription_events(workspace,site,identity_id,subscription_id,revision desc);
alter table source_private.member_purchases enable row level security;
alter table source_private.member_subscription_events enable row level security;
revoke all on source_private.member_purchases,source_private.member_subscription_events
  from public,anon,authenticated,service_role;

-- Pin what the buyer purchased in the existing stock reservation transaction.
-- The payment store clears products at settlement. The hold alone grants nothing.
create or replace function public.source_member_reserve(ws text, website text, member_nonce text, input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  shop text; products jsonb; buyer uuid; customer uuid; reserved jsonb;
begin
  if input->>'p_site_key' is distinct from (ws||'/'||website) then
    raise sqlstate 'PT403' using message='Wrong site';
  end if;
  shop:=source_private.shop_schema(ws,website,null,null);
  select policy->'products' into products from source_private.member_policies
    where workspace=ws and site=website for share;
  if exists (select from jsonb_array_elements(input->'p_products') line where products ? (line->>'id')) then
    customer:=(input#>>'{p_checkout_payload,order,shop_customer_id}')::uuid;
    if customer is null or
       input->>'p_principal' is distinct from ('shop:customer:'||customer||':'||customer) then
      raise sqlstate 'PT401' using message='Sign in to purchase membership';
    end if;
    -- Match 010 and activeShopUser: older signed-in accounts can have no
    -- session generation until the first password change or disablement.
    execute format('select id from %I.shop_identities where customer_id=$1 and session_version::text is not distinct from $2
      and password_hash is not null and disabled_at is null for share',shop)
      into buyer using customer,member_nonce;
    if buyer is null then raise sqlstate 'PT401' using message='Sign in to purchase membership'; end if;
  end if;
  reserved:=public.source_shop(ws,website,null,null,'call',
    jsonb_build_object('name','finance_reserve_checkout','arguments',input))->'data';
  -- A concurrent request with the same checkout key can return the first
  -- reservation. Only that reservation's own transaction may record its grants.
  if buyer is not null and reserved->>'mode'='live' and reserved->>'status'='reserved'
    and reserved->>'id'=input->>'p_id' then
    insert into source_private.member_purchases(workspace,site,identity_id,attempt_id,product_id,role_id)
      select ws,website,buyer,(reserved->>'id')::uuid,(line->>'id')::uuid,products->>(line->>'id')
      from jsonb_array_elements(reserved->'products') line where products ? (line->>'id')
      on conflict do nothing;
  end if;
  return reserved;
end $$;
revoke all on function public.source_member_reserve(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_member_reserve(text,text,text,jsonb) to service_role;

-- A trusted website adapter sends the verified state with a strictly increasing
-- per-subscription revision. Retain even an older event as an idempotency receipt.
create or replace function public.source_member_subscription(ws text, website text, input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  shop text; person uuid:=(input->>'identityId')::uuid; confirmed uuid;
  sub text:=input->>'subscriptionId'; rev bigint:=(input->>'revision')::bigint;
  plan_id text:=input->>'plan'; expiry timestamptz:=(input->>'paidUntil')::timestamptz;
  mapped text; previous source_private.member_subscription_events%rowtype;
begin
  if input->>'mode' is distinct from 'live' then raise sqlstate 'PT400' using message='Invalid payment mode'; end if;
  shop:=source_private.shop_schema(ws,website,null,null);
  perform pg_advisory_xact_lock(hashtextextended('subscription/'||ws||'/'||website,0));
  select * into previous from source_private.member_subscription_events
    where workspace=ws and site=website and event_id=input->>'eventId';
  if found then
    if (previous.subscription_id,previous.revision,previous.identity_id,previous.plan,previous.status,previous.paid_until)
      is distinct from (sub,rev,person,plan_id,input->>'status',expiry)
      then raise sqlstate 'PT409' using message='Event changed'; end if;
    return '{"received":true,"result":"duplicate"}';
  end if;
  select * into previous from source_private.member_subscription_events
    where workspace=ws and site=website and subscription_id=sub order by revision desc limit 1;
  if previous.identity_id<>person or exists (
    select from source_private.member_subscription_events where workspace=ws and site=website and subscription_id=sub and revision=rev
  ) then raise sqlstate 'PT409' using message='Subscription conflict'; end if;

  execute format('select id from %I.shop_identities where id=$1 for share',shop) into confirmed using person;
  if confirmed is null then raise sqlstate 'PT404' using message='Account missing'; end if;
  select policy->'plans'->>plan_id into mapped from source_private.member_policies
    where workspace=ws and site=website for share;
  if not found then raise sqlstate 'PT404' using message='Policy missing'; end if;
  insert into source_private.member_subscription_events
    (workspace,site,event_id,subscription_id,revision,identity_id,plan,role_id,status,paid_until)
    values(ws,website,input->>'eventId',sub,rev,person,plan_id,mapped,input->>'status',expiry);
  -- An unknown plan still supersedes a previous plan. Don't retain the old
  -- rights and don't let a future mapping activate an unrecognised purchase.
  return jsonb_build_object('received',true,'result',case
    when previous.revision>rev then 'outdated'
    when plan_id is not null and mapped is null then 'unmapped'
    else 'stored' end);
end $$;
revoke all on function public.source_member_subscription(text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_member_subscription(text,text,jsonb) to service_role;

create or replace function source_private.member_paid_roles(ws text, website text, shop text, person uuid)
returns text[] language plpgsql stable set search_path='' as $$
declare purchased text[]:='{}'; subscriptions text[];
begin
  if not exists (select from source_private.shops s where s.workspace=ws and s.site=website and s.schema_name=shop)
    then return '{}'; end if;
  if exists (select from source_private.member_purchases where workspace=ws and site=website and identity_id=person) then
    execute format('select array(
      select distinct p.role_id from source_private.member_purchases p
      join %1$I.finance_checkout_attempts a on a.id=p.attempt_id and a.site_key=$1||''/''||$2
      join %1$I.orders o on o.payment_attempt_id=a.id and o.order_number=a.order_number
      join %1$I.shop_identities i on i.id=p.identity_id and i.customer_id=o.shop_customer_id
      where p.workspace=$1 and p.site=$2 and p.identity_id=$3
        and a.status=''paid'' and a.mode=''live'' and a.provider_reference is not null
        and a.late_payment_at is null and a.refunded_minor=0
        and o.payment_status=''paid'' and o.test_payment is false and o.shop_ownership_required
    )',shop) into purchased using ws,website,person;
  end if;
  -- Filter only after selecting the most recent revision. Otherwise an
  -- expired or revoked subscription could fall back to an earlier grant.
  subscriptions:=array(
    select latest.role_id from (
      select distinct on (subscription_id) status,role_id,paid_until
      from source_private.member_subscription_events
      where workspace=ws and site=website and identity_id=person
      order by subscription_id,revision desc
    ) latest where latest.status='active' and latest.role_id is not null and latest.paid_until>statement_timestamp()
  );
  return purchased||subscriptions;
end $$;
revoke all on function source_private.member_paid_roles(text,text,text,uuid) from public,anon,authenticated,service_role;
notify pgrst,'reload schema';
commit;
