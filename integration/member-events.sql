-- Installed after 010–014 in shared-source.sh. No real provider operations.
begin;
do $$
declare
  person uuid := '66666666-6666-4666-8666-666666666666';
  customer uuid := '44444444-4444-4444-8444-444444444444';
  nonce text := '99999999-9999-4999-8999-999999999999';
  item uuid := '11111111-1111-4111-8111-111111111111';
  shop text; result jsonb; site text; cfg jsonb; v jsonb; history jsonb;
  claims jsonb := jsonb_build_object('customer',customer,'nonce',nonce);
  assignment jsonb := jsonb_build_object('id',person,'roles','["manual"]'::jsonb,'policyVersion',1,'version',0,'suspended',false);
  state jsonb := jsonb_build_object('mode','live','identityId',person,'subscriptionId','sub-private','eventId','evt-private',
    'revision',1,'status','active','plan','premium-monthly','paidUntil',now()+interval '30 days');
  revoked jsonb := (state-'plan'-'paidUntil')||'{"eventId":"evt-stop","revision":3,"status":"revoked"}';
  attempt uuid; n integer; args jsonb; payment jsonb;
  plan jsonb := '{"mode":"live","lowStockThreshold":5,"customer":{"updateProfile":false,"marketingOptIn":false},
    "order":{"shop_customer_id":"44444444-4444-4444-8444-444444444444","customer_email":"same@example.test",
      "customer_name":"Member","payment_method":"card","currency":"USD","total":50,"subtotal":50,"discount_total":0,"item_count":2,"items":"[]"}}';
begin
  if has_function_privilege('authenticated','public.source_member_subscription(text,text,jsonb)','execute')
    or has_function_privilege('anon','public.source_member_reserve(text,text,text,jsonb)','execute')
    or has_table_privilege('service_role','source_private.member_purchases','select')
    or has_table_privilege('authenticated','source_private.member_subscription_events','select') then
    raise exception 'Billing access escaped service functions'; end if;
  cfg:='{"version":0,"policy":{"permissions":["read","download"],"roles":[
    {"id":"basic","label":"Basic","permissions":["read"],"includes":[]},
    {"id":"manual","label":"Manual","permissions":[],"includes":[],"assignable":true},
    {"id":"premium","label":"Premium","permissions":["download"],"includes":["basic"]}],
    "signup":["basic"],"resources":[],"products":{"11111111-1111-4111-8111-111111111111":"premium"},
    "plans":{"premium-monthly":"premium"}}}';
  set local role service_role;
  foreach site in array array['one','two'] loop
    perform public.source_shop_install(site,'main','owner',null);
    perform public.source_shop(site,'main',null,null,'insert',jsonb_build_object('table','customers','rows',jsonb_build_array(
      jsonb_build_object('id',customer,'name','Member','email','same@example.test'))));
    perform public.source_shop(site,'main',null,null,'insert',jsonb_build_object('table','shop_identities','rows',jsonb_build_array(
      jsonb_build_object('id',person,'customer_id',customer,'email','same@example.test','password_hash','fixture','session_version',nonce))));
    perform public.source_members(site,'main','owner',null,'configure',cfg);
  end loop;
  perform public.source_members('one','main','owner',null,'assign',assignment);
  begin
    perform public.source_member_subscription('one','main',state||'{"mode":"test"}');
    raise exception 'Test subscription accepted';
  exception when sqlstate 'PT400' then null; end;
  begin
    perform public.source_member_subscription('one','main',state||jsonb_build_object('identityId',gen_random_uuid()));
    raise exception 'Nonmember accepted';
  exception when sqlstate 'PT404' then null; end;
  -- An unavailable activity store must roll back the grant, leaving the
  -- delivery retryable. Force an insert failure only inside this fixture.
  reset role;
  alter table source_private.automation_events add constraint fixture_no_receipts check (state<>'received') not valid;
  set local role service_role;
  begin
    perform public.source_member_subscription('one','main',state);
    raise exception 'Receipt failure not reported';
  exception when check_violation then null; end;
  reset role;
  alter table source_private.automation_events drop constraint fixture_no_receipts;
  set local role service_role;
  if public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual"]' then
    raise exception 'Receipt failure leaked a grant'; end if;
  result:=public.source_member_subscription('one','main',state);
  if result->>'result'<>'stored' or public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual","premium"]' then
    raise exception 'Verified subscription not applied'; end if;
  if public.source_members('two','main',null,null,'access',claims)->'roles'<>'["basic"]' then
    raise exception 'Subscription escaped workspace'; end if;
  if public.source_member_subscription('one','main',state)->>'result'<>'duplicate' then raise exception 'Duplicate not detected'; end if;
  foreach v in array array[state||'{"plan":"changed"}', state||'{"eventId":"different"}',
    state||jsonb_build_object('identityId',gen_random_uuid(),'eventId','missing','revision',2)] loop
    begin
      perform public.source_member_subscription('one','main',v);
      raise exception 'Subscription changed on replay';
    exception when sqlstate 'PT409' then null; end;
  end loop;
  history:=public.source_automation('one','main','owner',null,'history','{}');
  if jsonb_array_length(history)<>1 or history->0->>'event'<>'subscription.active' or history->0->>'status'<>'received'
    or history::text like '%private%' or history::text like '%premium%' or history::text like '%'||person::text||'%' then
    raise exception 'Incorrect subscription history'; end if;
  perform public.source_member_subscription('one','main',revoked);
  result:=public.source_member_subscription('one','main',state||'{"eventId":"evt-slow","revision":2}');
  if result->>'result'<>'outdated' or public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual"]' then
    raise exception 'Old renewal displaced a revocation or a different grant'; end if;
  perform public.source_members('one','main','owner',null,'assign',assignment||'{"suspended":true,"version":1}');
  perform public.source_member_subscription('one','main',state||'{"eventId":"evt-renew","revision":4}');
  if public.source_members('one','main',null,null,'access',claims)->'roles'<>'[]' then raise exception 'Suspension bypassed'; end if;
  perform public.source_members('one','main','owner',null,'assign',assignment||'{"version":2}');
  if public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual","premium"]' then
    raise exception 'Restore lost renewal'; end if;
  perform public.source_member_subscription('one','main',state||jsonb_build_object('eventId','evt-expired','revision',5,'paidUntil',now()-interval '1 day'));
  if public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual"]' then
    raise exception 'Expiry fell back to older renewal'; end if;
  result:=public.source_member_subscription('one','main',state||'{"eventId":"evt-other","revision":6,"plan":"other"}');
  if result->>'result'<>'unmapped' then raise exception 'Unknown plan not flagged'; end if;
  perform public.source_shop('one','main',null,null,'insert',jsonb_build_object('table','products','rows',jsonb_build_array(
    jsonb_build_object('id',item,'slug','member','title','Member','price',25,'currency','USD','inventory',20,
      'availability','in_stock','publish_status','published','published_data',jsonb_build_object(
        'title','Member','slug','member','price',25,'currency','USD','inventory',20,'availability','in_stock')))));
  for n in 1..3 loop
    attempt:=gen_random_uuid();
    args:=jsonb_build_object('p_site_key','one/main','p_id',attempt,'p_provider','stripe','p_key_hash',repeat(n::text,64),
      'p_request_hash',repeat('a',64),'p_principal','shop:customer:'||customer||':'||customer,'p_amount_minor',5000,
      'p_currency','usd','p_order_number','A-'||n,'p_discount_id',null,
      'p_checkout_payload',jsonb_set(plan,'{order,order_number}',to_jsonb('A-'||n))||jsonb_build_object('mode',case n when 1 then 'demo' else 'live' end),
      'p_products',jsonb_build_array(jsonb_build_object('id',item,'slug','member','unitAmountMinor',2500,'currency','usd','quantity',2,'preorder',false)));
    begin
      perform public.source_member_reserve('one','main',nonce,args||'{"p_principal":"guest"}');
      raise exception 'Guest accepted for membership';
    exception when sqlstate 'PT401' then null; end;
    begin
      perform public.source_member_reserve('one','main','stale',args);
      raise exception 'Stale session accepted';
    exception when sqlstate 'PT401' then null; end;
    begin
      perform public.source_member_reserve('two','main',nonce,args);
      raise exception 'Foreign attempt accepted';
    exception when sqlstate 'PT403' then null; end;
    begin
      perform public.source_member_reserve('one','main',null,args);
      raise exception 'Missing nonce accepted for current session';
    exception when sqlstate 'PT401' then null; end;
    result:=public.source_member_reserve('one','main',nonce,args);
    if result::text like '%'||nonce||'%' then raise exception 'Session value in checkout'; end if;
    if public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual"]' then
      raise exception 'Hold granted access'; end if;
    payment:=jsonb_build_object('p_site_key','one/main','p_id',attempt,'p_provider','stripe',
      'p_reference','cs_'||n,'p_amount_minor',5000,'p_currency','usd');
    if n=2 then
      perform public.source_shop('one','main',null,null,'call',jsonb_build_object('name','finance_close_checkout',
        'arguments',jsonb_build_object('p_site_key','one/main','p_id',attempt,'p_actor','admin@example.test','p_reference',null,'p_issue',null,'p_payable_until',now()+interval '1 hour')));
    end if;
    perform public.source_shop('one','main',null,null,'call',jsonb_build_object('name','finance_settle_checkout',
      'arguments',payment||'{"p_status":"paid"}'));
    result:=public.source_members('one','main',null,null,'access',claims);
    if n<3 and result->'roles'<>'["basic","manual"]' then raise exception 'Demo or late settlement granted access'; end if;
    if n=3 and result->'roles'<>'["basic","manual","premium"]' then raise exception 'Live purchase missing %',result; end if;
  end loop;
  -- A second source of the same role must survive a partial refund.
  perform public.source_member_subscription('one','main',state||'{"eventId":"evt-also","revision":7}');
  perform public.source_shop('one','main',null,null,'call',jsonb_build_object('name','finance_record_refund',
    'arguments',payment||'{"p_refund_reference":"re_3","p_refund_minor":1000,"p_refund_status":"succeeded"}'));
  if public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual","premium"]' then
    raise exception 'Refund removed independent subscription'; end if;
  perform public.source_member_subscription('one','main',revoked||'{"eventId":"evt-end","revision":8}');
  if public.source_members('one','main',null,null,'access',claims)->'roles'<>'["basic","manual"]' then
    raise exception 'Refunded access remained'; end if;
  if public.source_members('two','main',null,null,'access',claims)->'roles'<>'["basic"]' then raise exception 'Purchase leaked'; end if;
  -- Legacy signed-in accounts with a NULL session generation remain valid
  -- until their first reset or disablement. Guest email is never sufficient.
  reset role;
  shop:=source_private.shop_schema('one','main',null,null);
  execute format('update %I.shop_identities set session_version=null where id=$1',shop) using person;
  begin
    perform public.source_member_reserve('one','main',null,args||'{"p_principal":"guest"}');
    raise exception 'Guest matched a legacy account';
  exception when sqlstate 'PT401' then null; end;
  if public.source_member_reserve('one','main',null,args)->>'id' is distinct from attempt::text then
    raise exception 'Signed-in legacy buyer blocked'; end if;
  -- A later change to mapping cannot convert this historical checkout.
  perform public.source_members('one','main','owner',null,'configure',
    jsonb_set(cfg||'{"version":1}','{policy,products}','{}'));
  args:=jsonb_set(args||jsonb_build_object('p_id',gen_random_uuid(),'p_key_hash',repeat('4',64),'p_principal','guest',
    'p_order_number','A-4'),'{p_checkout_payload,order,order_number}','"A-4"') #- '{p_checkout_payload,order,shop_customer_id}';
  result:=public.source_member_reserve('one','main',null,args);
  if result->>'status' is distinct from 'reserved' then raise exception 'Ordinary guest order blocked'; end if;
  if (select count(*) from source_private.member_purchases where workspace='one')<>2 then
    raise exception 'Duplicate, demo or guest purchase recorded'; end if;
  execute format('select to_jsonb(o) from %I.orders o where payment_attempt_id=$1',shop) into result using attempt;
  if result is null or result::text like '%'||nonce||'%' or result::text like '%premium%' or result::text like '%'||person||'%' then
    raise exception 'Unexpected order metadata'; end if;
end $$;
rollback;
