-- Two shops in one database, holding rows with the same IDs. Every table,
-- function and publish path runs against one shop. The other must not change,
-- and nothing it holds may be returned.
create schema shop_test;
create function shop_test.schema_of(ws text, website text) returns text language sql as
  $$ select schema_name from source_private.shops where workspace=ws and site=website $$;
-- A fingerprint of every row in one shop.
create function shop_test.contents(shop text) returns text language plpgsql as $$
declare rel text; part text; whole text := '';
begin
  for rel in select relname from pg_class where relnamespace=shop::regnamespace and relkind='r' order by relname loop
    execute format('select coalesce(md5(string_agg(t::text,''|'' order by t::text)),'''') from %I.%I t',shop,rel) into part;
    whole := whole || rel || part;
  end loop;
  return md5(whole);
end $$;
create function shop_test.fails(statement text, code text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Expected % from: %', code, statement;
exception when others then
  if sqlstate is distinct from code then raise exception 'Expected %, got % (%) from: %', code, sqlstate, sqlerrm, statement; end if;
end $$;
grant usage on schema shop_test to service_role;
grant execute on all functions in schema shop_test to service_role;

set role service_role;
do $$ begin
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'select','{"table":"products","select":["*"]}')$q$,'PT503');
  -- An editor, an outsider, a shopper request and an unknown site can't install one.
  perform shop_test.fails($q$select public.source_shop_install('one','main','editor','ok')$q$,'PT403');
  perform shop_test.fails($q$select public.source_shop_install('two','main','editor','ok')$q$,'PT403');
  perform shop_test.fails($q$select public.source_shop_install('one','main',null,null)$q$,'PT403');
  perform shop_test.fails($q$select public.source_shop_install('one','missing','owner',null)$q$,'PT404');
  if public.source_shop_install('one','main','owner',null)->>'created' <> 'true'
    or public.source_shop_install('two','main','owner',null)->>'created' <> 'true'
    or public.source_shop_install('one','main','owner',null)->>'created' <> 'false' then raise exception 'Install is wrong'; end if;
end $$;
reset role;

do $$
declare r record; f record; api_role text;
begin
  if (select count(distinct schema_name) from source_private.shops) <> 2 then raise exception 'Shops share a schema'; end if;
  -- No API role can reach a shop schema directly, so exposing one by mistake grants nothing.
  foreach api_role in array array['anon','authenticated','service_role'] loop
    for r in select schema_name from source_private.shops loop
      if has_schema_privilege(api_role,r.schema_name,'usage') then raise exception '% can use a shop schema', api_role; end if;
    end loop;
    for f in select p.oid::regprocedure as signature from pg_proc p where p.pronamespace='source_private'::regnamespace loop
      if has_function_privilege(api_role,f.signature,'execute') and has_schema_privilege(api_role,'source_private','usage') then
        raise exception '% can call %', api_role, f.signature; end if;
    end loop;
    if api_role<>'service_role' and (has_function_privilege(api_role,'public.source_shop(text,text,text,text,text,jsonb)','execute')
      or has_function_privilege(api_role,'public.source_shop_publish(text,text,text,text,text,jsonb)','execute')
      or has_function_privilege(api_role,'public.source_shop_install(text,text,text,text)','execute')) then raise exception '% can call a shop function', api_role; end if;
  end loop;
  -- No object in a shop refers to another shop or to the public schema.
  for r in select s.schema_name, o.schema_name as other from source_private.shops s join source_private.shops o on o.schema_name<>s.schema_name loop
    for f in select p.proname, pg_get_functiondef(p.oid) as body from pg_proc p where p.pronamespace=r.schema_name::regnamespace loop
      if f.body like '%'||r.other||'%' or f.body ~ '\mpublic\.' or f.body like '%''public''%' then raise exception '%.% leaves its shop', r.schema_name, f.proname; end if;
    end loop;
    if exists (select from pg_constraint c join pg_class t on t.oid=c.confrelid
        where c.connamespace=r.schema_name::regnamespace and t.relnamespace<>c.connamespace)
      or exists (select from pg_trigger g join pg_class t on t.oid=g.tgrelid join pg_proc p on p.oid=g.tgfoid
        where t.relnamespace=r.schema_name::regnamespace and not g.tgisinternal and p.pronamespace<>t.relnamespace) then
      raise exception '% has a constraint or trigger outside itself', r.schema_name; end if;
  end loop;
end $$;

-- The same IDs, codes, emails and references in both shops.
set role service_role;
do $$
declare s record; note text; op record;
begin
  for s in select * from (values ('one','Shop A'),('two','Shop B')) v(ws,label) loop
    note := s.label || ' private';
    for op in select * from jsonb_each(jsonb_build_object(
      'product_categories',jsonb_build_object('id','10000000-0000-4000-8000-000000000001','name',note,'slug','same'),
      'products',jsonb_build_object('id','11111111-1111-4111-8111-111111111111','slug','same','title',note,'price',25,'currency','USD','inventory',9,
        'availability','in_stock','publish_status','published','published_data',jsonb_build_object('title',note,'slug','same','price',25,'currency','USD','inventory',9,'availability','in_stock')),
      'discount_codes',jsonb_build_object('id','33333333-3333-4333-8333-333333333333','code','SAME','discount_type','fixed_amount','amount',5,'minimum_subtotal',0,'usage_limit',9,'times_used',0,'active',true),
      'customers',jsonb_build_object('id','44444444-4444-4444-8444-444444444444','name',note,'email','same@example.test')
    )) loop
      perform public.source_shop(s.ws,'main',null,null,'insert',jsonb_build_object('table',op.key,'rows',jsonb_build_array(op.value)));
    end loop;
    perform public.source_shop(s.ws,'main',null,null,'insert',jsonb_build_object('table','shop_identities','rows',jsonb_build_array(
      jsonb_build_object('id','66666666-6666-4666-8666-666666666666','email','same@example.test','password_hash',note,'customer_id','44444444-4444-4444-8444-444444444444'))));
    perform public.source_shop(s.ws,'main',null,null,'insert',jsonb_build_object('table','shop_saved_carts','rows',jsonb_build_array(
      jsonb_build_object('site',s.ws||'/main','customer_id','44444444-4444-4444-8444-444444444444','revision',1,'snapshot',jsonb_build_object('note',note),'receipts','[]'::jsonb))));
    perform public.source_shop(s.ws,'main',null,null,'insert',jsonb_build_object('table','product_reviews','rows',jsonb_build_array(
      jsonb_build_object('product','same','customer_name',note,'rating','5'))));
    perform public.source_shop(s.ws,'main',null,null,'insert',jsonb_build_object('table','orders','rows',jsonb_build_array(
      jsonb_build_object('id','77777777-7777-4777-8777-777777777777','order_number','SAME-1','customer_name',note,'customer_email','same@example.test','status','pending','payment_status','awaiting','currency','USD','total',10))));
  end loop;
end $$;
reset role;

do $$
declare
  other text := shop_test.schema_of('two','main'); before text := shop_test.contents(shop_test.schema_of('two','main'));
  rel text; result jsonb; site_key text;
  attempt uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; closed uuid := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  lines jsonb := '[{"id":"11111111-1111-4111-8111-111111111111","slug":"same","unitAmountMinor":2500,"currency":"usd","quantity":2,"preorder":false}]';
  plan jsonb := '{"lowStockThreshold":5,"customer":{"updateProfile":false,"marketingOptIn":false},"order":{"order_number":"A-1","shop_customer_id":"44444444-4444-4444-8444-444444444444",
    "customer_email":"same@example.test","customer_name":"Shop A","payment_method":"card","currency":"USD","total":50,"subtotal":50,"discount_total":0,"item_count":2,"items":"[]"}}';
  function_name text; args jsonb;
begin
  set local role service_role;
  -- Every table: read, count, change and delete.
  foreach rel in array array['products','product_categories','product_reviews','orders','customers','discount_codes','shop_identities','shop_saved_carts',
      'finance_checkout_attempts','simulated_checkouts','cms_record_versions'] loop
    result := public.source_shop('one','main',null,null,'select',jsonb_build_object('table',rel,'select','["*"]'::jsonb,'count',true));
    if result::text like '%Shop B%' then raise exception '% returned another shop', rel; end if;
    if rel in ('products','orders','customers','shop_identities','shop_saved_carts','product_reviews') and result::text not like '%Shop A%' then raise exception '% is missing its own row', rel; end if;
  end loop;

  -- Every function the API may call.
  site_key := 'one/main';
  for function_name,args in select * from (values
    ('platform_site_ready','{}'::jsonb),
    ('register_shop_customer','{"customer_name":"New","account_email":"new@example.test","account_password_hash":"hash","customer_marketing_opt_in":false}'),
    ('shopper_orders','{"owner_id":null,"legacy_email":"same@example.test","requested_number":null}'),
    ('finance_reserve_checkout',jsonb_build_object('p_id',attempt,'p_site_key',site_key,'p_provider','stripe','p_key_hash',repeat('a',64),'p_request_hash',repeat('b',64),
      'p_principal','shop:44444444-4444-4444-8444-444444444444','p_amount_minor',5000,'p_currency','usd','p_order_number','A-1','p_checkout_payload',plan,'p_products',lines,'p_discount_id',null)),
    ('finance_claim_recovery',jsonb_build_object('p_site_key',site_key)),
    ('finance_defer_recovery',jsonb_build_object('p_site_key',site_key,'p_id',attempt,'p_lease',attempt,'p_issue',null)),
    ('finance_record_session',jsonb_build_object('p_site_key',site_key,'p_id',attempt,'p_provider','stripe','p_reference','cs_a','p_amount_minor',5000,'p_currency','usd','p_redirect_url','https://pay.example.test/a')),
    ('finance_settle_checkout',jsonb_build_object('p_site_key',site_key,'p_id',attempt,'p_provider','stripe','p_reference','cs_a','p_amount_minor',5000,'p_currency','usd','p_status','paid')),
    ('finance_record_refund',jsonb_build_object('p_site_key',site_key,'p_id',attempt,'p_provider','stripe','p_reference','cs_a','p_amount_minor',5000,'p_currency','usd','p_refund_reference','re_a','p_refund_minor',1000,'p_refund_status','succeeded')),
    -- A second attempt that is closed by hand, paid with another amount, then correctly, and handled.
    ('finance_reserve_checkout',jsonb_build_object('p_id',closed,'p_site_key',site_key,'p_provider','stripe','p_key_hash',repeat('e',64),'p_request_hash',repeat('b',64),
      'p_principal','guest','p_amount_minor',5000,'p_currency','usd','p_order_number','A-3','p_checkout_payload',jsonb_set(plan,'{order,order_number}','"A-3"'),'p_products',lines,'p_discount_id',null)),
    ('finance_close_checkout',jsonb_build_object('p_site_key',site_key,'p_id',closed,'p_actor','admin@example.test','p_reference',null,'p_issue',null,'p_payable_until',now()+interval '1 hour')),
    ('finance_flag_payment',jsonb_build_object('p_site_key',site_key,'p_id',closed,'p_reference','cs_late','p_issue','mismatch','p_reported_minor',4000,'p_reported_currency','eur')),
    ('finance_settle_checkout',jsonb_build_object('p_site_key',site_key,'p_id',closed,'p_provider','stripe','p_reference','cs_late','p_amount_minor',5000,'p_currency','usd','p_status','paid')),
    ('finance_handle_late_payment',jsonb_build_object('p_site_key',site_key,'p_id',closed,'p_actor','admin@example.test')),
    ('commit_simulated_checkout',jsonb_build_object('p_site_key',site_key,'p_key_hash',repeat('c',64),'p_request_hash',repeat('d',64),
      'p_order','{"id":"88888888-8888-4888-8888-888888888888","order_number":"A-2","customer_name":"Shop A","customer_email":"same@example.test","status":"pending","payment_status":"awaiting","payment_method":"eft","shop_ownership_required":true,"currency":"USD","total":25,"items":"[]"}'::jsonb,
      'p_receipt','{"orderNumber":"A-2"}'::jsonb,'p_products','[{"id":"11111111-1111-4111-8111-111111111111","slug":"same","price":25,"currency":"USD","quantity":1,"preorder":false}]'::jsonb,
      'p_discount',null,'p_marketing_opt_in',null,'p_low_stock',5))
  ) v(n,a) loop
    result := public.source_shop('one','main',null,null,'call',jsonb_build_object('name',function_name,'arguments',args));
    if result::text like '%Shop B%' then raise exception '% returned another shop', function_name; end if;
  end loop;
  -- A payment made in one shop doesn't exist in the other, whichever site key is claimed.
  perform shop_test.fails(format($q$select public.source_shop('two','main',null,null,'call','{"name":"finance_settle_checkout","arguments":{"p_site_key":"one/main","p_id":"%s","p_provider":"stripe","p_reference":"cs_a","p_amount_minor":5000,"p_currency":"usd","p_status":"paid"}}')$q$,attempt),'PT404');

  perform public.source_shop('one','main','owner',null,'update','{"table":"customers","values":{"name":"Shop A changed"},"where":[{"column":"id","op":"eq","value":"44444444-4444-4444-8444-444444444444"}]}');
  perform public.source_shop('one','main','owner',null,'update','{"table":"discount_codes","values":{"amount":7},"where":[{"column":"code","op":"eq","value":"SAME"}]}');
  perform public.source_shop('one','main','owner',null,'delete','{"table":"product_reviews","where":[{"column":"product","op":"eq","value":"same"}]}');
  perform public.source_shop('one','main','owner',null,'delete','{"table":"shop_identities","where":[{"column":"email","op":"eq","value":"same@example.test"}]}');
  reset role;
  if shop_test.contents(other) is distinct from before then raise exception 'One shop changed another'; end if;
  execute format('select inventory from %I.products',shop_test.schema_of('one','main')) into rel;
  if rel <> '6' then raise exception 'Checkout did not hold stock in its own shop: %', rel; end if;
end $$;

-- Payments that were under way settle on an archived site. Nothing else about it can be read or changed.
update source_private.sites set active=false where workspace='one' and slug='main';
set role service_role;
do $$
declare name text; asked jsonb := '{"archived":true,"table":"finance_checkout_attempts","select":["status"],"count":true}';
begin
  if (public.source_shop('one','main',null,null,'select',asked)->>'total')::integer <> 2 then raise exception 'Archived payments were not found'; end if;
  perform shop_test.fails(format('select public.source_shop(''one'',''main'',null,null,''select'',%L)',asked-'archived'),'PT404');
  perform shop_test.fails(format('select public.source_shop(''one'',''main'',''owner'',null,''select'',%L)',asked),'PT403');
  perform shop_test.fails(format('select public.source_shop(''one'',''main'',null,null,''select'',%L)',asked||'{"table":"orders"}'),'PT403');
  perform shop_test.fails(format('select public.source_shop(''one'',''main'',null,null,''update'',%L)',asked),'PT403');
  perform public.source_shop('one','main',null,null,'call','{"archived":true,"name":"finance_claim_recovery","arguments":{"p_site_key":"one/main"}}');
  -- Refunds are allowed too. This payment doesn't exist.
  perform shop_test.fails(format('select public.source_shop(''one'',''main'',null,null,''call'',%L)',jsonb_build_object('archived',true,'name','finance_record_refund','arguments',
    jsonb_build_object('p_site_key','one/main','p_id',gen_random_uuid(),'p_provider','stripe','p_reference','none','p_amount_minor',1,'p_currency','usd','p_refund_reference','none','p_refund_minor',1,'p_refund_status','succeeded'))),'PT404');
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'call','{"archived":true,"name":"finance_claim_recovery","arguments":{"p_site_key":"one/main"}}')$q$,'PT403');
  foreach name in array array['finance_reserve_checkout','finance_close_checkout','finance_handle_late_payment','register_shop_customer','shopper_orders','commit_simulated_checkout'] loop
    perform shop_test.fails(format('select public.source_shop(''one'',''main'',null,null,''call'',%L)',jsonb_build_object('archived',true,'name',name,'arguments','{}'::jsonb)),'PT403');
  end loop;
  perform shop_test.fails($q$select public.source_shop('one','main',null,null,'call','{"archived":true}')$q$,'PT403');
  perform shop_test.fails(format('select public.source_shop(''one'',''blog'',null,null,''select'',%L)',asked),'PT503');
end $$;
reset role;
update source_private.sites set active=true where workspace='one' and slug='main';

-- What the gateway refuses.
set role service_role;
do $$
declare name text; result jsonb;
begin
  foreach name in array array['cms_publish_reviewed_at','cms_publish_reviewed','cms_apply_selection','cms_stage_reviewed','cms_publish_products','consume_request_limit','set_products_updated_at','source_cms'] loop
    perform shop_test.fails(format($q$select public.source_shop('one','main','owner',null,'call','{"name":"%s","arguments":{}}')$q$,name),'PT403');
  end loop;
  foreach name in array array['cms_publication','cms_staging_content','articles','site_settings','cms_file_deletions','agency_documents','public.products','products; drop table x','source_private.records'] loop
    perform shop_test.fails(format($q$select public.source_shop('one','main','owner',null,'select','{"table":"%s","select":["*"]}')$q$,name),'PT403');
  end loop;
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'select','{"table":"products","select":["id, (select 1)"]}')$q$,'42703');
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'select','{"table":"products","select":["tableoid"]}')$q$,'42703');
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'select','{"table":"products","select":["id"],"order":[{"column":"id desc; select 1","ascending":true}]}')$q$,'42703');
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'delete','{"table":"products","where":[]}')$q$,'PT400');
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'update','{"table":"products","values":{"title":"x"}}')$q$,'PT400');
  -- The same grants as a dedicated site: payment attempts only change through their functions.
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'update','{"table":"finance_checkout_attempts","values":{"status":"paid"},"where":[{"column":"provider","op":"eq","value":"stripe"}]}')$q$,'42501');
  perform shop_test.fails($q$select public.source_shop('one','main','owner',null,'delete','{"table":"finance_checkout_attempts","where":[{"column":"provider","op":"eq","value":"stripe"}]}')$q$,'42501');
  -- A person's current access is checked in the database on every call.
  perform shop_test.fails($q$select public.source_shop('two','main','editor','ok','select','{"table":"products","select":["*"]}')$q$,'PT403');
  perform shop_test.fails($q$select public.source_shop('one','main','editor','old','select','{"table":"products","select":["*"]}')$q$,'PT403');
  perform shop_test.fails($q$select public.source_shop('one','blog','owner',null,'select','{"table":"products","select":["*"]}')$q$,'PT503');
  result := public.source_shop('one','main','owner',null,'select',$q${"table":"products","select":["title"],"where":[{"column":"title","op":"eq","value":"' or true --"}]}$q$);
  if result->'data' <> '[]'::jsonb then raise exception 'A value was not quoted'; end if;
end $$;
reset role;

-- Products and content publish in one transaction, under one revision.
do $$
declare
  shop text := shop_test.schema_of('one','main'); other text := shop_test.schema_of('two','main');
  before text := shop_test.contents(shop_test.schema_of('two','main')); other_site jsonb;
  g bigint; live uuid; marker uuid; stamp jsonb; result jsonb; release jsonb; checkpoints bigint; title text;
  product text := '11111111-1111-4111-8111-111111111111';
  put jsonb := '[{"collection":"custom-events","record":{"id":"joint","values":{"title":"Joint"},"liveValues":{"title":"Joint"},"publishStatus":"published"}}]';
begin
  select to_jsonb(s) into other_site from source_private.sites s where workspace='two' and slug='main';
  update source_private.sites set collections='[]' where workspace='one' and slug='main' and collections is null;
  perform public.source_shop('one','main','owner',null,'update',jsonb_build_object('table','products','values',
    '{"title":"Reviewed","publish_status":"queued_to_publish"}'::jsonb,'where',jsonb_build_array(jsonb_build_object('column','id','op','eq','value',product))));
  select generation,revision into g,live from source_private.sites where workspace='one' and slug='main';
  stamp := public.source_shop('one','main','owner',null,'select','{"table":"products","select":["updated_at"]}')#>'{data,0,updated_at}';
  release := jsonb_build_object('generation',g,'liveRevision',live,'collections',(select collections from source_private.sites where workspace='one' and slug='main'),
    'put',put,'remove','[]'::jsonb,'deletions','[]'::jsonb,'selected',false,
    'queues',jsonb_build_object('products',jsonb_build_array(jsonb_build_object('id',product,'modifiedAt',stamp)),'product_categories','[]'::jsonb));
  select count(*) into checkpoints from source_private.checkpoints;
  execute format('select revision from %I.cms_publication',shop) into marker;

  set local role service_role;
  -- Stale content must not publish the product, and a stale product must not publish the content.
  perform shop_test.fails(format('select public.source_shop_publish(''one'',''main'',''owner'',null,''publish'',%L)',release||jsonb_build_object('generation',g-1)),'PT409');
  perform shop_test.fails(format('select public.source_shop_publish(''one'',''main'',''owner'',null,''publish'',%L)',release||jsonb_build_object('liveRevision',gen_random_uuid())),'PT409');
  perform shop_test.fails(format('select public.source_shop_publish(''one'',''main'',''owner'',null,''publish'',%L)',release||'{"queues":{"products":[],"product_categories":[]}}'),'PT409');
  perform shop_test.fails(format('select public.source_shop_publish(''one'',''main'',''owner'',null,''publish'',%L)',release||'{"queues":{"orders":[]}}'),'PT400');
  perform shop_test.fails(format('select public.source_shop_publish(''one'',''main'',null,null,''publish'',%L)',release),'PT403');
  perform shop_test.fails(format('select public.source_shop_publish(''two'',''main'',''editor'',''ok'',''publish'',%L)',release),'PT403');
  reset role;
  execute format('select published_data->>''title'' from %I.products',shop) into title;
  if title <> 'Shop A private' or (select count(*) from source_private.checkpoints) <> checkpoints
    or exists (select from source_private.records where id='joint')
    or (select revision from source_private.sites where workspace='one' and slug='main') <> live then raise exception 'A refused publish left something behind'; end if;

  -- Staging keeps the snapshot and changes nothing that is live.
  perform public.source_shop_publish('one','main','owner',null,'stage',release||jsonb_build_object('snapshot',
    jsonb_build_object('site','one/main','revision',gen_random_uuid(),'collections','{}'::jsonb,'redirects','[]'::jsonb)));
  if (select revision from source_private.sites where workspace='one' and slug='main') <> live then raise exception 'Staging changed what is live'; end if;
  if (select count(*) from source_private.checkpoints where event='staging' and workspace='one') <> 1
    or (select count(*) from source_private.checkpoints) <> checkpoints+1 then raise exception 'Staging is not a version'; end if;
  release := release || jsonb_build_object('generation',g+1);

  result := public.source_shop_publish('one','main','owner',null,'publish',release);
  execute format('select revision from %I.cms_publication',shop) into marker;
  execute format('select published_data->>''title'' from %I.products',shop) into title;
  live := (result->>'revision')::uuid;
  if result->>'published'<>'1' or title<>'Reviewed' or marker<>live
    or (select revision from source_private.sites where workspace='one' and slug='main') <> live
    or not exists (select from source_private.checkpoints where workspace='one' and site='main' and revision=live)
    or not exists (select from source_private.records where workspace='one' and site='main' and id='joint') then raise exception 'Joint publish is incomplete: %', result; end if;

  -- One selected product.
  perform public.source_shop('one','main','owner',null,'update',jsonb_build_object('table','products','values',
    '{"title":"Selected","publish_status":"draft"}'::jsonb,'where',jsonb_build_array(jsonb_build_object('column','id','op','eq','value',product))));
  stamp := public.source_shop('one','main','owner',null,'select','{"table":"products","select":["updated_at"]}')#>'{data,0,updated_at}';
  result := public.source_shop_publish('one','main','owner',null,'publish',release||jsonb_build_object('generation',g+2,'liveRevision',live,'selected',true,'put','[]'::jsonb,
    'columns','{"products":{"title":"title","slug":"slug","price":"price","currency":"currency","inventory":"inventory","availability":"availability"}}'::jsonb,
    'queues',jsonb_build_object('products',jsonb_build_array(jsonb_build_object('id',product,'modifiedAt',stamp)))));
  if result->>'published'<>'1' or (result->>'revision')::uuid=live then raise exception 'Selected publish is wrong'; end if;
  live := (result->>'revision')::uuid;

  -- Withdrawing a live product changes the website's revision with it.
  perform public.source_shop('one','main','owner',null,'update',jsonb_build_object('table','products','values',
    '{"publish_status":"not_published","published_data":null}'::jsonb,'where',jsonb_build_array(jsonb_build_object('column','id','op','eq','value',product))));
  execute format('select revision from %I.cms_publication',shop) into marker;
  if marker=live or marker<>(select revision from source_private.sites where workspace='one' and slug='main') then raise exception 'Withdrawal left the old revision'; end if;

  if shop_test.contents(other) is distinct from before
    or (select to_jsonb(s) from source_private.sites s where workspace='two' and slug='main') is distinct from other_site then raise exception 'Publishing changed another shop'; end if;
end $$;

-- A new template step stops every shop until the upgrade runs, and then reaches all of them.
begin;
do $$
declare step integer := (select max(position)+1 from source_private.shop_template);
begin
  perform source_private.add_shop_step(step,'fixture','alter table {{shop}}.customers add column fixture text;');
  perform shop_test.fails($q$select public.source_shop('one','main',null,null,'select','{"table":"customers","select":["id"]}')$q$,'PT503');
  perform shop_test.fails($q$select public.source_shop('one','main',null,null,'select','{"archived":true,"table":"finance_checkout_attempts","select":["id"]}')$q$,'PT503');
  perform source_private.upgrade_shops();
  perform public.source_shop('one','main',null,null,'select','{"table":"customers","select":["fixture"]}');
  perform public.source_shop('two','main',null,null,'select','{"table":"customers","select":["fixture"]}');
  perform shop_test.fails(format('select source_private.add_shop_step(%s,''fixture'',''select 1'')',step),'P0001');
  -- An archived site is closed to shoppers and callbacks. Its shop is still there when it returns.
  update source_private.sites set active=false where workspace='one' and slug='main';
  perform shop_test.fails($q$select public.source_shop('one','main',null,null,'select','{"table":"customers","select":["id"]}')$q$,'PT404');
  update source_private.sites set active=true where workspace='one' and slug='main';
  if jsonb_array_length(public.source_shop('one','main',null,null,'select','{"table":"customers","select":["id"]}')->'data')<1 then raise exception 'Restore lost the shop'; end if;
end $$;
rollback;
drop schema shop_test cascade;
\echo Passed two isolated shops, joint publishing, refusals and upgrades
