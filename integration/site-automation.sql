-- Disposable shared fixture. Exercise the actual submission, registration,
-- payment and worker transactions. Restore the original directory and shops.
begin;
insert into source_private.people(id,email,name,session_version) values('manager','manager@example.test','Manager','now');
insert into source_private.members values('one','manager','admin',false);
do $$ begin
  if has_function_privilege('anon','public.source_automation(text,text,text,text,text,jsonb)','execute') or
     has_function_privilege('authenticated','public.source_form_submit_notify(text,text,jsonb,jsonb)','execute') or
     has_function_privilege('authenticated','public.source_shop_notify(text,text,text,text,text,jsonb,jsonb)','execute') or
     has_table_privilege('service_role','source_private.automation_events','select') then raise exception 'Automation privilege'; end if;
end $$;
set local role service_role;
do $$
declare
  form jsonb := '{"id":"contact-1","receipt":"private","record":{"id":"contact-1","createdAt":"2027-01-01T00:00:00Z","values":{"form":"contact",
    "submissionId":"private","email":"first@example.test","phone":"private",
    "customFields":"{\"fields\":[{\"key\":\"company\",\"value\":\"First\"},{\"key\":\"private\",\"value\":42}]}"}}}';
  rules jsonb := '[{"id":"sales","label":"Lead","binding":"original","fields":["email","answer.company"]},
    {"id":"marketing","label":"Newsletter","binding":"other","when":"marketing","fields":["email"]}]';
  history jsonb; batch jsonb; job jsonb;
begin
  if public.source_form_submit_notify('one','main',form,rules)<>'created' then raise exception 'Form'; end if;
  if public.source_form_submit_notify('one','main',form,'[{"id":"changed"}]')<>'duplicate' then raise exception 'Duplicate'; end if;
  perform public.source_forms('one','main','manager','now','import','{"rows":[{"id":"old","createdAt":"2027-01-01T00:00:00Z","values":{"form":"contact","submissionId":"historic"}}]}');
  history:=public.source_automation('one','main','manager','now','history','{}');
  if jsonb_array_length(history)<>2 or history::text ~ 'private|original|first@|contact-1|sales' then
    raise exception 'Leaked data, consent error or duplicate delivery';
  end if;
  if public.source_automation('one','blog','owner',null,'history','{}')<>'[]' or
     public.source_automation('two','main',null,null,'claim','{}')<>'[]' then raise exception 'Wrong site'; end if;
  begin perform public.source_automation('one','main','editor','ok','history','{}');
    raise exception 'Editor read activity'; exception when sqlstate 'PT403' then null; end;
  begin perform public.source_automation('one','main','manager','old','history','{}');
    raise exception 'Revoked session'; exception when sqlstate 'PT403' then null; end;
  begin perform public.source_automation('one','main','owner',null,'claim','{}');
    raise exception 'Operator accessed worker'; exception when sqlstate 'PT403' then null; end;
  batch:=public.source_automation('one','main',null,null,'claim','{}');
  job:=batch->0;
  if jsonb_array_length(batch)<>1 or job->'payload' is distinct from '{"email":"first@example.test","answer.company":"First"}'::jsonb
    or public.source_automation('one','main',null,null,'claim','{}')<>'[]' then raise exception 'Selection or lease'; end if;
  if public.source_automation('one','main',null,null,'finish',job||jsonb_build_object('lease',gen_random_uuid(),'outcome','delivered'))<>'false'
    then raise exception 'Stale worker'; end if;
  if public.source_automation('one','main',null,null,'finish',job||'{"outcome":"retry"}')<>'true' then raise exception 'Transient failure'; end if;
  if public.source_automation('one','main',null,null,'claim','{}')<>'[]' then raise exception 'Backoff'; end if;
end $$;
reset role;
-- Simulate a worker interrupted during its last allowed attempt.
update source_private.automation_events set due=now()-interval '1 second',lease=gen_random_uuid(),attempts=5
  where destination='sales';
set local role service_role;
do $$
declare job jsonb; request jsonb;
begin
  if public.source_automation('one','main',null,null,'claim','{}')<>'[]' then raise exception 'Retry limit'; end if;
  select value into strict job from jsonb_array_elements(public.source_automation('one','main','manager','now','history','{}'))
    where value->>'status'='failed';
  request:=jsonb_build_object('id',job->>'id','bindings',jsonb_build_object('sales','original'));
  begin perform public.source_automation('one','main','manager','now','retry',request);
    raise exception 'Client retry'; exception when sqlstate 'PT403' then null; end;
  begin perform public.source_automation('one','blog','owner',null,'retry',request);
    raise exception 'Sibling retry'; exception when sqlstate 'PT409' then null; end;
  begin perform public.source_automation('one','main','owner',null,'retry',request||'{"bindings":{"sales":"different"}}');
    raise exception 'Redirected retry'; exception when sqlstate 'PT409' then null; end;
  perform public.source_automation('one','main','owner',null,'retry',request);
  job:=public.source_automation('one','main',null,null,'claim','{}')->0;
  if job->>'id' is distinct from request->>'id' or
     public.source_automation('one','main',null,null,'finish',job||'{"outcome":"delivered"}')<>'true' then
    raise exception 'Retry did not keep the same ID';
  end if;
  begin perform public.source_automation('one','main','owner',null,'retry',request);
    raise exception 'Already delivered'; exception when sqlstate 'PT409' then null; end;
end $$;
reset role;
do $$ begin
  if exists(select from source_private.automation_events where payload is not null) then raise exception 'Kept PII'; end if;
end $$;

set local role service_role;
do $$
declare
  attempt uuid; amount jsonb; mode text; order_data jsonb; batch jsonb; checkout jsonb;
  targets jsonb:='[{"id":"packing","binding":"address","fields":["orderNumber","customerEmail"]}]';
begin
  perform public.source_shop_install('one','main','owner',null);
  perform public.source_shop_notify('one','main',null,null,'call','{"name":"register_shop_customer",
    "arguments":{"customer_name":"Paid","account_email":"new@example.test","account_password_hash":"secret","customer_marketing_opt_in":false}}',
    '[{"id":"signup","binding":"first","fields":["name","account_password_hash"]}]');
  batch:=public.source_automation('one','main',null,null,'claim','{}');
  if jsonb_array_length(batch)<>1 or batch#>'{0,payload}' is distinct from '{"name":"Paid"}'::jsonb then raise exception 'Signup data'; end if;
  perform public.source_shop('one','main',null,null,'insert','{"table":"products","rows":[{
    "id":"11111111-1111-4111-8111-111111111111","slug":"same","title":"Demo","price":25,"currency":"USD","inventory":9,
    "availability":"in_stock","publish_status":"published","published_data":{"title":"Demo","slug":"same","price":25,
    "currency":"USD","inventory":9,"availability":"in_stock"}}]}');
  foreach mode in array array['live','demo','before'] loop
    attempt:=gen_random_uuid();
    amount:=jsonb_build_object('p_site_key','one/main','p_provider','stripe','p_id',attempt,'p_amount_minor',2500,'p_currency','usd');
    order_data:=jsonb_build_object('mode',case when mode='demo' then 'demo' else 'live' end,
      'customer','{"updateProfile":false,"marketingOptIn":false}'::jsonb,'order',jsonb_build_object('order_number',mode,'customer_name','Buyer',
      'customer_email','buyer@example.test','payment_method','card','currency','USD','total',25,'subtotal',25,'discount_total',0,'item_count',1,'items','[]'));
    perform public.source_shop('one','main',null,null,'call',jsonb_build_object('name','finance_reserve_checkout','arguments',
      amount||jsonb_build_object('p_key_hash',repeat(left(attempt::text,8),8),'p_request_hash',repeat('b',64),
      'p_principal','guest','p_order_number',mode,'p_checkout_payload',order_data,'p_discount_id',null,
      'p_products','[{"id":"11111111-1111-4111-8111-111111111111","slug":"same","unitAmountMinor":2500,"currency":"usd","quantity":1,"preorder":false}]'::jsonb)));
    checkout:=jsonb_build_object('name','finance_settle_checkout','arguments',amount||jsonb_build_object('p_reference','cs_'||mode,'p_status','paid'));
    if mode='before' then perform public.source_shop('one','main',null,null,'call',checkout); end if;
    perform public.source_shop_notify('one','main',null,null,'call',checkout,targets);
    perform public.source_shop_notify('one','main',null,null,'call',checkout,'[{"id":"changed","binding":"new","fields":[]}]');
  end loop;
  batch:=public.source_automation('one','main',null,null,'claim','{}');
  if jsonb_array_length(batch)<>1 or batch#>'{0,payload}' is distinct from '{"orderNumber":"live","customerEmail":"buyer@example.test"}'::jsonb
    then raise exception 'Paid delivery mismatch'; end if;
end $$;
reset role;
-- An unsafe target can be retried only when the agency restores the
-- original destination. Even an early failure gets at most one extra series.
do $$
declare job jsonb; request jsonb;
begin
  select value into strict job from jsonb_array_elements(public.source_automation('one','main','owner',null,'history','{}'))
    where value->>'event'='account.created' and value->>'direction'='out';
  request:=jsonb_build_object('id',job->>'id','bindings',jsonb_build_object('signup','first'));
  update source_private.automation_events set state='failed', lease=null where destination='signup';
  perform public.source_automation('one','main','owner',null,'retry',request);
  if public.source_automation('one','main',null,null,'claim','{}')#>>'{0,id}' is distinct from job->>'id' then
    raise exception 'Early failure retry'; end if;
  update source_private.automation_events set attempts=6,due=now() where destination='signup';
  if public.source_automation('one','main',null,null,'claim','{}')<>'[]' then raise exception 'Too many retries'; end if;
  begin perform public.source_automation('one','main','owner',null,'retry',request);
    raise exception 'Second replay'; exception when sqlstate 'PT409' then null; end;
  update source_private.automation_events set created_at=now()-interval '31 days' where payload is not null;
  perform public.source_automation('one','main',null,null,'claim','{}');
  if exists(select from source_private.automation_events where payload is not null or lease is not null)
    then raise exception 'Expired data retained'; end if;
end $$;
rollback;
\echo Passed atomic form, signup and live payment notifications, isolation, consent, cutover, leases and retry controls
