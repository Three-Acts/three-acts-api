-- Run in a disposable database after applying the checked-in migrations.
set role service_role;

select id from public.finance_checkout_attempts limit 0;

do $$
begin
  begin
    update public.finance_checkout_attempts set status = 'paid';
    raise exception 'Service role could bypass the Finance transition RPCs';
  exception when insufficient_privilege then
    null;
  end;
end $$;

insert into public.products (id, slug, title, price, currency, inventory, availability, publish_status, published_data)
values
  ('11111111-1111-4111-8111-111111111111', 'finance-fixture', 'Draft fixture', 25, 'USD', 3, 'low_stock', 'draft',
    '{"title":"Live fixture","slug":"finance-fixture","price":25,"currency":"USD","inventory":3,"availability":"low_stock"}'),
  ('22222222-2222-4222-8222-222222222222', 'finance-preorder', 'Preorder fixture', 10, 'USD', 0, 'preorder', 'published',
    '{"title":"Preorder fixture","slug":"finance-preorder","price":10,"currency":"USD","inventory":0,"availability":"preorder"}');

insert into public.discount_codes (id, code, discount_type, amount, minimum_subtotal, usage_limit, times_used, active)
  values ('33333333-3333-4333-8333-333333333333', 'FINANCE_FIXTURE', 'fixed_amount', 5, 0, 1, 0, true);

insert into public.customers (id, name, email, total_orders, lifetime_value)
values
  ('44444444-4444-4444-8444-444444444444', 'Finance identity', 'finance-shopper@example.test', 1, 17),
  ('55555555-5555-4555-8555-555555555555', 'Another identity', 'finance-guest@example.test', 2, 39);

do $$
declare
  product_id uuid := '11111111-1111-4111-8111-111111111111';
  preorder_id uuid := '22222222-2222-4222-8222-222222222222';
  discount_id uuid := '33333333-3333-4333-8333-333333333333';
  shopper_id uuid := '44444444-4444-4444-8444-444444444444';
  expire_id uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  paid_id uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  guest_id uuid := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  closure_id uuid := 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  site text := 'fixture/store';
  principal text := 'shop:' || shopper_id::text;
  product_lines jsonb := jsonb_build_array(
    jsonb_build_object('id', product_id, 'slug', 'finance-fixture', 'unitAmountMinor', 2500, 'currency', 'usd', 'quantity', 2, 'preorder', false),
    jsonb_build_object('id', preorder_id, 'slug', 'finance-preorder', 'unitAmountMinor', 1000, 'currency', 'usd', 'quantity', 1, 'preorder', true)
  );
  plan jsonb := jsonb_build_object(
    'lowStockThreshold', 5, 'customer', jsonb_build_object('updateProfile', true, 'marketingOptIn', false),
    'order', jsonb_build_object(
      'order_number', 'FIN-EXPIRE', 'shop_customer_id', shopper_id, 'customer_email', 'finance-shopper@example.test',
      'customer_name', 'Finance identity', 'payment_method', 'card', 'currency', 'USD', 'total', 55,
      'shipping_name', 'Recipient', 'shipping_address', '10 Delivery Road', 'shipping_city', 'Cape Town',
      'shipping_postal_code', '8000', 'shipping_country', 'ZA',
      'billing_name', 'Finance identity', 'billing_address', '6 Billing Lane', 'billing_city', 'Johannesburg',
      'billing_postal_code', '2000', 'billing_country', 'ZA',
      'subtotal', 60, 'discount_total', 5, 'discount_code', 'FINANCE_FIXTURE', 'item_count', 3, 'items', '[]'
    ),
    'discount', jsonb_build_object('code', 'FINANCE_FIXTURE', 'kind', 'fixed_amount', 'amount', 5, 'minimumSubtotal', 0)
  );
  result jsonb;
  open_attempt_id uuid;
  fixture_number text;
begin
  result := public.finance_reserve_checkout(expire_id, site, 'stripe', repeat('1', 64), repeat('a', 64),
    principal, 5500, 'usd', 'FIN-EXPIRE', plan, product_lines, discount_id);
  if result->>'status' <> 'reserved'
    or (select inventory from public.products where id = product_id) <> 1
    or (select published_data->>'inventory' from public.products where id = product_id) <> '1'
    or (select inventory from public.products where id = preorder_id) <> 0
    or (select times_used from public.discount_codes where id = discount_id) <> 1
    or exists (select from public.orders where order_number = 'FIN-EXPIRE')
  then
    raise exception 'Reservation, stock, discount or pending order state is incorrect';
  end if;

  result := public.finance_reserve_checkout(paid_id, site, 'stripe', repeat('1', 64), repeat('a', 64),
    principal, 1500, 'usd', 'IGNORED', null, null, null);
  if result->>'id' <> expire_id::text or result->>'amount_minor' <> '5500' then
    raise exception 'Replay did not preserve the original attempt and price';
  end if;
  begin
    perform public.finance_reserve_checkout(paid_id, site, 'stripe', repeat('1', 64), repeat('b', 64),
      principal, 5500, 'usd', 'FIN-EXPIRE', plan, product_lines, discount_id);
    raise exception 'Changed request was allowed to reuse the idempotency key';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.finance_reserve_checkout(paid_id, site, 'stripe', repeat('1', 64), repeat('a', 64),
      'guest', 5500, 'usd', 'FIN-EXPIRE', plan, product_lines, discount_id);
    raise exception 'Another shopper was allowed to reuse the idempotency key';
  exception when sqlstate 'PT409' then null;
  end;

  plan := jsonb_set(plan, '{order,order_number}', '"FIN-PAID"');
  begin
    perform public.finance_reserve_checkout(paid_id, site, 'stripe', repeat('2', 64), repeat('a', 64),
      principal, 5500, 'usd', 'FIN-PAID', plan, product_lines, discount_id);
    raise exception 'An overlapping checkout exceeded available stock';
  exception when sqlstate 'PT409' then null;
  end;

  result := public.finance_record_session(site, expire_id, 'stripe', 'cs_finance_expire', 5500, 'usd', 'https://checkout.stripe.com/c/pay/fixture');
  if result->>'status' <> 'pending' then raise exception 'Provider session did not become pending'; end if;
  begin
    perform public.finance_settle_checkout('fixture/other', expire_id, 'stripe', 'cs_finance_expire', 5500, 'usd', 'paid');
    raise exception 'A different site settled the attempt';
  exception when sqlstate 'PT404' then null;
  end;
  begin
    perform public.finance_settle_checkout(site, expire_id, 'stripe', 'cs_finance_expire', 5499, 'usd', 'paid');
    raise exception 'A lower amount settled the order';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.finance_settle_checkout(site, expire_id, 'stripe', 'cs_finance_expire', 5500, 'eur', 'paid');
    raise exception 'A different currency settled the order';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.finance_settle_checkout(site, expire_id, 'stripe', 'cs_finance_other', 5500, 'usd', 'paid');
    raise exception 'A different provider reference settled the order';
  exception when sqlstate 'PT409' then null;
  end;

  -- An editor's draft title affects neither the live snapshot nor release.
  update public.products set title = 'Later draft' where id = product_id;
  result := public.finance_settle_checkout(site, expire_id, 'stripe', 'cs_finance_expire', 5500, 'usd', 'expired');
  perform public.finance_settle_checkout(site, expire_id, 'stripe', 'cs_finance_expire', 5500, 'usd', 'expired');
  if result->>'status' <> 'expired' or result->'checkout_payload' <> '{}'::jsonb or result->>'redirect_url' is not null
    or (select inventory from public.products where id = product_id) <> 3
    or (select published_data->>'inventory' from public.products where id = product_id) <> '3'
    or (select published_data->>'title' from public.products where id = product_id) <> 'Live fixture'
    or (select title from public.products where id = product_id) <> 'Later draft'
    or (select times_used from public.discount_codes where id = discount_id) <> 0
    or exists (select from public.orders where order_number = 'FIN-EXPIRE')
  then
    raise exception 'Expiry did not reverse the reservation exactly once or disturbed editorial fields';
  end if;

  -- A payment after expiry is kept for review. It never becomes an order.
  result := public.finance_settle_checkout(site, expire_id, 'stripe', 'cs_finance_expire', 5500, 'usd', 'paid');
  if result->>'status' <> 'expired' or result->>'recovery_issue' <> 'late_payment'
    or exists (select from public.orders where order_number = 'FIN-EXPIRE')
    or (select inventory from public.products where id = product_id) <> 3
  then
    raise exception 'Expiry was overwritten by a late payment';
  end if;

  -- Definite provider events may arrive before the initial HTTP response.
  perform public.finance_reserve_checkout(paid_id, site, 'stripe', repeat('2', 64), repeat('a', 64),
    principal, 5500, 'usd', 'FIN-PAID', plan, product_lines, discount_id);
  result := public.finance_settle_checkout(site, paid_id, 'stripe', 'cs_finance_paid', 5500, 'usd', 'paid');
  perform public.finance_settle_checkout(site, paid_id, 'stripe', 'cs_finance_paid', 5500, 'usd', 'paid');
  perform public.finance_record_session(site, paid_id, 'stripe', 'cs_finance_paid', 5500, 'usd', 'https://checkout.stripe.com/c/pay/stale');
  if result->>'status' <> 'paid'
    or (select status from public.finance_checkout_attempts where id = paid_id) <> 'paid'
    or (select count(*) from public.orders where payment_attempt_id = paid_id and order_number = 'FIN-PAID'
      and status = 'paid' and payment_status = 'paid' and shop_customer_id = shopper_id
      and shop_ownership_required and total = 55) <> 1
    or (select inventory from public.products where id = product_id) <> 1
    or (select times_used from public.discount_codes where id = discount_id) <> 1
    or (select total_orders from public.customers where id = shopper_id) <> 2
    or (select lifetime_value from public.customers where id = shopper_id) <> 72
  then
    raise exception 'Paid transition must atomically settle one order and aggregate its shopper once';
  end if;

  if not exists (
    select from public.orders where payment_attempt_id = paid_id
      and shipping_name = 'Recipient' and shipping_address = '10 Delivery Road' and shipping_city = 'Cape Town'
      and shipping_postal_code = '8000' and shipping_country = 'ZA'
      and billing_name = 'Finance identity' and billing_address = '6 Billing Lane' and billing_city = 'Johannesburg'
      and billing_postal_code = '2000' and billing_country = 'ZA'
  ) or not exists (
    select from public.customers where id = shopper_id and address = '6 Billing Lane'
      and city = 'Johannesburg' and postal_code = '2000' and country = 'ZA'
  ) then
    raise exception 'Delivery must retain the shipping destination separately from the member billing address';
  end if;

  begin
    update public.orders set payment_status = 'refunded' where payment_attempt_id = paid_id;
    raise exception 'Generic CRUD rewrote a provider-owned payment state';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    update public.orders set shop_customer_id = null where payment_attempt_id = paid_id;
    raise exception 'Generic CRUD rewrote the shopper owner';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    update public.orders set shop_ownership_required = false where payment_attempt_id = paid_id;
    raise exception 'Generic CRUD loosened provider-backed shopper access';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    update public.orders set total = 1 where payment_attempt_id = paid_id;
    raise exception 'Generic CRUD rewrote the settlement amount';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    delete from public.orders where payment_attempt_id = paid_id;
    raise exception 'Generic CRUD deleted a provider-backed order';
  exception when sqlstate 'PT409' then null;
  end;
  update public.orders set status = 'fulfilled', notes = 'Packed' where payment_attempt_id = paid_id;
  update public.orders set status = 'shipped', tracking_number = 'FIXTURE' where payment_attempt_id = paid_id;
  if (select tracking_number from public.orders where payment_attempt_id = paid_id) <> 'FIXTURE' then
    raise exception 'Legitimate fulfillment changes were refused';
  end if;
  begin
    update public.orders set status = 'paid' where payment_attempt_id = paid_id;
    raise exception 'A shipped order was downgraded';
  exception when sqlstate 'PT409' then null;
  end;

  -- Guests in shared realms cannot mutate profiles by supplying an email.
  plan := jsonb_build_object(
    'customer', jsonb_build_object('updateProfile', false, 'marketingOptIn', false),
    'order', jsonb_build_object('order_number', 'FIN-GUEST', 'customer_email', 'finance-guest@example.test',
      'customer_name', 'Not the account holder', 'payment_method', 'card', 'currency', 'USD', 'total', 10,
      'subtotal', 10, 'item_count', 1, 'items', '[]')
  );
  perform public.finance_reserve_checkout(guest_id, site, 'stripe', repeat('3', 64), repeat('c', 64),
    'guest', 1000, 'usd', 'FIN-GUEST', plan, jsonb_build_array(product_lines->1), null);
  perform public.finance_settle_checkout(site, guest_id, 'stripe', 'cs_finance_guest', 1000, 'usd', 'paid');
  if (select total_orders from public.customers where email = 'finance-guest@example.test') <> 2
    or (select shop_customer_id from public.orders where payment_attempt_id = guest_id) is not null
    or (select inventory from public.products where id = preorder_id) <> 0
  then
    raise exception 'Shared realm guest was attached to another account or changed preorder stock';
  end if;

  plan := jsonb_set(jsonb_set(jsonb_set(plan, '{order,order_number}', '"FIN-CLOSURE"'),
    '{order,customer_email}', '"finance-shopper@example.test"'), '{order,shop_customer_id}', to_jsonb(shopper_id));
  perform public.finance_reserve_checkout(closure_id, site, 'stripe', repeat('4', 64), repeat('d', 64),
    principal, 1000, 'usd', 'FIN-CLOSURE', plan, jsonb_build_array(product_lines->1), null);
  delete from public.customers where id = shopper_id;
  insert into public.customers (email, total_orders) values ('finance-shopper@example.test', 0);
  perform public.finance_settle_checkout(site, closure_id, 'stripe', 'cs_finance_closure', 1000, 'usd', 'paid');
  if exists (select from public.orders where payment_attempt_id in (paid_id, closure_id) and shop_customer_id is not null)
    or not exists (select from public.orders where payment_attempt_id = closure_id and payment_status = 'paid')
    or (select total_orders from public.customers where email = 'finance-shopper@example.test') <> 0
  then
    raise exception 'Account closure blocked settlement or attached it to a replacement account';
  end if;

  plan := jsonb_set(plan #- '{order,shop_customer_id}', '{order,customer_email}', '"Finance-guest@Example.test"');
  for i in 1..3 loop
    fixture_number := 'FIN-GUEST-PENDING-' || i;
    result := public.finance_reserve_checkout(gen_random_uuid(), site, 'stripe', repeat((i + 6)::text, 64), repeat('e', 64),
      'guest', 1000, 'usd', fixture_number, jsonb_set(plan, '{order,order_number}', to_jsonb(fixture_number)),
      jsonb_build_array(product_lines->1), null);
    if i = 1 then open_attempt_id := (result->>'id')::uuid; end if;
  end loop;
  plan := jsonb_set(jsonb_set(plan, '{order,order_number}', '"FIN-GUEST-PENDING-4"'),
    '{order,customer_email}', '" finance-guest@example.test "');
  begin
    perform public.finance_reserve_checkout(gen_random_uuid(), site, 'stripe', repeat('a', 64), repeat('e', 64),
      'guest', 1000, 'usd', 'FIN-GUEST-PENDING-4', plan, jsonb_build_array(product_lines->1), null);
    raise exception 'A guest evaded the open reservation limit by changing address casing and whitespace';
  exception when sqlstate 'PT429' then null;
  end;
  result := public.finance_reserve_checkout(gen_random_uuid(), site, 'stripe', repeat('7', 64), repeat('e', 64),
    'guest', 1000, 'usd', 'IGNORED', null, null, null);
  if result->>'id' <> open_attempt_id::text then
    raise exception 'A retry of an active attempt was blocked by the quota';
  end if;
  perform public.finance_settle_checkout(site, open_attempt_id, 'stripe', 'cs_finance_limit_release', 1000, 'usd', 'failed');
  perform public.finance_reserve_checkout(gen_random_uuid(), site, 'stripe', repeat('a', 64), repeat('e', 64),
    'guest', 1000, 'usd', 'FIN-GUEST-PENDING-4', plan, jsonb_build_array(product_lines->1), null);
end
$$;

do $$
declare
  orphan_id uuid := '11110000-1111-4111-8111-111111111111';
  linked_id uuid := '22220000-2222-4222-8222-222222222222';
  customer jsonb := '{"updateProfile":false,"marketingOptIn":false}';
  plan jsonb := jsonb_build_object('customer', customer, 'order', jsonb_build_object(
    'order_number', 'FIN-NO-SESSION', 'customer_email', 'finance-orphan@example.test',
    'customer_name', 'Finance recovery', 'payment_method', 'card', 'currency', 'USD',
    'total', 25, 'subtotal', 25, 'item_count', 1, 'items', '[]'));
begin
  perform public.finance_reserve_checkout(orphan_id, 'fixture/store', 'stripe', repeat('b', 64), repeat('f', 64),
    'guest', 2500, 'usd', 'FIN-NO-SESSION', plan,
    '[{"id":"11111111-1111-4111-8111-111111111111","slug":"finance-fixture","unitAmountMinor":2500,"currency":"usd","quantity":1,"preorder":false}]', null);
  if (select inventory from public.products where slug = 'finance-fixture') <> 0 then
    raise exception 'Missing-session fixture did not reserve the last unit';
  end if;
  begin
    perform public.finance_settle_checkout('fixture/store', orphan_id, 'stripe', null, 2500, 'usd', 'expired');
    raise exception 'A fresh payment creation attempt was expired without a reference';
  exception when sqlstate 'PT409' then null;
  end;
  plan := jsonb_set(jsonb_set(plan, '{order,order_number}', '"FIN-WITH-SESSION"'), '{order,total}', '10');
  perform public.finance_reserve_checkout(linked_id, 'fixture/store', 'stripe', repeat('c', 64), repeat('f', 64),
    'guest', 1000, 'usd', 'FIN-WITH-SESSION', plan,
    '[{"id":"22222222-2222-4222-8222-222222222222","slug":"finance-preorder","unitAmountMinor":1000,"currency":"usd","quantity":1,"preorder":true}]', null);
  perform public.finance_record_session('fixture/store', linked_id, 'stripe', 'cs_finance_recovery', 1000, 'usd', null);
end $$;

-- Production uses the ordinary provider-operation window. Age the fixtures
-- directly here instead of giving the API role write access to attempt rows.
reset role;
update public.finance_checkout_attempts set created_at = now() - interval '61 minutes'
  where order_number in ('FIN-NO-SESSION', 'FIN-WITH-SESSION');
set role service_role;

do $$
declare
  orphan_id uuid := '11110000-1111-4111-8111-111111111111';
  linked_id uuid := '22220000-2222-4222-8222-222222222222';
  expired jsonb;
begin
  begin
    perform public.finance_settle_checkout('fixture/store', linked_id, 'stripe', null, 1000, 'usd', 'expired');
    raise exception 'A provider-bound checkout was released without the provider reference';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.finance_settle_checkout('fixture/store', orphan_id, 'stripe', null, 2500, 'usd', 'paid');
    raise exception 'An unreferenced checkout was marked paid';
  exception when sqlstate 'PT409' then null;
  end;
  begin
    perform public.finance_settle_checkout('fixture/store', orphan_id, 'stripe', null, 2500, 'usd', 'failed');
    raise exception 'An unreferenced checkout was marked failed';
  exception when sqlstate 'PT409' then null;
  end;
  expired := public.finance_settle_checkout('fixture/store', orphan_id, 'stripe', null, 2500, 'usd', 'expired');
  if expired->>'status' <> 'expired' or expired->>'provider_reference' is not null
    or (select status from public.finance_checkout_attempts where id = linked_id) <> 'pending'
    or (select inventory from public.products where slug = 'finance-fixture') <> 1
    or (select published_data->>'inventory' from public.products where slug = 'finance-fixture') <> '1'
    or exists (select from public.orders where payment_attempt_id = orphan_id)
  then
    raise exception 'Missing-session expiry did not restore the stale reservation atomically';
  end if;
  if public.finance_settle_checkout('fixture/store', orphan_id, 'stripe', null, 2500, 'usd', 'expired') <> expired
    or (select inventory from public.products where slug = 'finance-fixture') <> 1
  then
    raise exception 'Missing-session expiry released stock twice on replay';
  end if;
end $$;

reset role;
do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated', 'outside_client'] loop
    if has_table_privilege(role_name, 'public.finance_checkout_attempts', 'SELECT')
      or has_function_privilege(role_name, 'public.finance_reserve_checkout(uuid,text,text,text,text,text,bigint,text,text,jsonb,jsonb,uuid)', 'EXECUTE')
      or has_function_privilege(role_name, 'public.finance_record_session(text,uuid,text,text,bigint,text,text)', 'EXECUTE')
      or has_function_privilege(role_name, 'public.finance_settle_checkout(text,uuid,text,text,bigint,text,text)', 'EXECUTE')
    then
      raise exception 'Unexpected browser Finance access for %', role_name;
    end if;
  end loop;
end $$;

\echo Verified Finance reservations, replay, amount/currency/site matching, atomic settlement, shopper separation, order protections and stale missing-session expiry.
