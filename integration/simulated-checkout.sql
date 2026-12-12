-- Dedicated demo RPC in a disposable commerce database.
begin;
set local role service_role;
do $$
declare
  stock uuid := gen_random_uuid();
  promo uuid := gen_random_uuid();
  guest uuid := gen_random_uuid();
  member uuid;
  details jsonb := jsonb_build_object(
    'id', guest, 'order_number', 'SIM-001', 'customer_email', 'demo@fixture.test',
    'shop_ownership_required', true, 'payment_method', 'eft', 'currency', 'USD', 'total', 0,
    'status', 'pending', 'payment_status', 'awaiting', 'placed_at', now(), 'discount_code', 'SIM100'
  );
  receipt jsonb := '{"orderNumber":"SIM-001"}';
  lines jsonb := jsonb_build_array(jsonb_build_object(
    'id', stock, 'slug', 'demo-stock', 'quantity', 2, 'currency', 'USD', 'price', 2, 'preorder', false
  ));
  code jsonb := jsonb_build_object('id', promo, 'code', 'SIM100', 'kind', 'percentage', 'amount', 100, 'minimumSubtotal', 0);
  original jsonb;
begin
  if has_table_privilege('anon', 'public.simulated_checkouts', 'select')
    or has_table_privilege('service_role', 'public.simulated_checkouts', 'update')
    or has_function_privilege('authenticated', 'public.commit_simulated_checkout(text,text,text,jsonb,jsonb,jsonb,jsonb,boolean,integer)', 'execute')
  then raise exception 'Demo checkout grants are too wide'; end if;
  insert into public.products (id, title, slug, price, currency, inventory, availability, publish_status, published_data)
    values (stock, 'Demo', 'demo-stock', 2, 'USD', 2, 'low_stock', 'draft',
      '{"slug":"demo-stock","price":2,"currency":"USD","availability":"low_stock","inventory":4}');
  insert into public.discount_codes (id, code, discount_type, amount, active, usage_limit, times_used)
    values (promo, 'SIM100', 'percentage', 100, true, 1, 0);
  original := public.commit_simulated_checkout('demo/shop', repeat('1',64), repeat('a',64), details, receipt, lines, code, true, 5);
  if original is distinct from receipt or original is distinct from
    public.commit_simulated_checkout('demo/shop', repeat('1',64), repeat('a',64), null, null, null, null, true, 5)
    or (select inventory from public.products where id = stock) <> 0
    or (select published_data->>'inventory' from public.products where id = stock) <> '2'
    or (select times_used from public.discount_codes where id = promo) <> 1
    or exists (select from public.customers where email = 'demo@fixture.test')
  then raise exception 'Guest replay duplicated an effect'; end if;
  begin
    perform public.commit_simulated_checkout('demo/shop', repeat('1',64), repeat('b',64), details, receipt, lines, code, true, 5);
    raise exception 'Mismatched request was replayed';
  exception when sqlstate 'PT422' then null; end;
  begin
    delete from public.orders where id = guest;
    raise exception 'An active hold could be orphaned';
  exception when sqlstate 'PT409' then null; end;
  member := public.register_shop_customer('Shopper', 'demo@fixture.test', 'fixture-hash', false);
  if public.shopper_orders(member, 'demo@fixture.test', null) <> '[]'::jsonb then
    raise exception 'Guest order leaked into the new account';
  end if;
  update public.orders set status = 'cancelled' where id = guest;
  update public.orders set status = 'cancelled' where id = guest;
  begin
    update public.orders set status = 'pending' where id = guest;
    raise exception 'Released order reopened';
  exception when sqlstate 'PT409' then null; end;
  if (select inventory from public.products where id = stock) <> 2
    or (select published_data->>'inventory' from public.products where id = stock) <> '4'
    or (select times_used from public.discount_codes where id = promo) <> 0
  then raise exception 'Incorrect release'; end if;

  details := details || jsonb_build_object(
    'id', gen_random_uuid(), 'shop_customer_id', member, 'order_number', 'SIM-002',
    'status', 'paid', 'payment_status', 'paid', 'payment_method', 'card'
  );
  receipt := '{"orderNumber":"SIM-002"}';
  update public.discount_codes set times_used = 1 where id = promo;
  begin
    perform public.commit_simulated_checkout('demo/shop', repeat('2',64), repeat('b',64), details, receipt, lines, code, true, 5);
    raise exception 'Exhausted promotion was accepted';
  exception when sqlstate 'PT409' then null; end;
  if (select inventory from public.products where id = stock) <> 2 then raise exception 'Stock rollback failed'; end if;
  update public.discount_codes set times_used = 0 where id = promo;
  perform public.commit_simulated_checkout('demo/shop', repeat('2',64), repeat('b',64), details, receipt, lines, code, true, 5);
  if (select marketing_opt_in from public.customers where id = member) is not true then raise exception 'Preference was lost'; end if;
  update public.customers set marketing_opt_in = false where id = member;
  perform public.commit_simulated_checkout('demo/shop', repeat('2',64), repeat('b',64), details, receipt, lines, code, true, 5);
  update public.orders set status = 'cancelled' where order_number = 'SIM-002';
  if (select marketing_opt_in from public.customers where id = member) is not false
    or (select total_orders from public.customers where id = member) <> 1
    or (select inventory from public.products where id = stock) <> 0
    or (select times_used from public.discount_codes where id = promo) <> 1
  then raise exception 'Replay or paid cancellation changed a settled order'; end if;
end;
$$;
rollback;
