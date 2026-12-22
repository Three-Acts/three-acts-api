-- The payment mode survives settlement, reaches the order and keeps test money out of customer totals.
begin;
set local role service_role;

do $$
declare
  site text := 'fixture/test-payments';
  shopper uuid := gen_random_uuid();
  product uuid := gen_random_uuid();
  payment uuid;
  payment_mode text;
  plan jsonb;
  result jsonb;
  purchase public.orders%rowtype;
  person public.customers%rowtype;
  n integer := 0;
begin
  insert into public.customers (id, name, email, total_orders, lifetime_value)
    values (shopper, 'Test shopper', 'test-payments@example.test', 2, 40);
  insert into public.products (id, slug, title, price, currency, inventory, availability, publish_status, published_data)
    values (product, 'test-payment', 'Test payment', 25, 'USD', 9, 'in_stock', 'published',
      '{"title":"Test payment","slug":"test-payment","price":25,"currency":"USD","inventory":9,"availability":"in_stock"}');

  foreach payment_mode in array array['demo', 'live', null] loop
    n := n + 1;
    payment := gen_random_uuid();
    plan := jsonb_build_object('customer', '{"updateProfile":true,"marketingOptIn":false}'::jsonb,
      'order', jsonb_build_object('order_number', 'MODE-' || n, 'customer_email', 'test-payments@example.test',
        'customer_name', 'Test shopper', 'shop_customer_id', shopper, 'payment_method', 'card', 'currency', 'USD',
        'total', 25, 'subtotal', 25, 'item_count', 1, 'items', '[]'));
    if payment_mode is not null then plan := plan || jsonb_build_object('mode', payment_mode); end if;
    result := public.finance_reserve_checkout(payment, site, 'stripe', repeat(n::text, 64), repeat('a', 64),
      'shop:' || shopper, 2500, 'usd', 'MODE-' || n, plan, jsonb_build_array(jsonb_build_object(
        'id', product, 'slug', 'test-payment', 'unitAmountMinor', 2500, 'currency', 'usd', 'quantity', 1, 'preorder', false)), null);
    if result->>'mode' is distinct from payment_mode then raise exception 'Reservation did not record the payment mode'; end if;

    result := public.finance_settle_checkout(site, payment, 'stripe', 'cs_mode_' || n, 2500, 'usd', 'paid');
    select * into purchase from public.orders where payment_attempt_id = payment;
    if result->>'mode' is distinct from payment_mode or purchase.test_payment is distinct from coalesce(payment_mode = 'demo', false) then
      raise exception 'Settlement lost the payment mode';
    end if;
    select * into person from public.customers where id = shopper;
    if payment_mode = 'demo' and (person.total_orders <> 2 or person.lifetime_value <> 40
        or person.first_order_at is not null or person.last_order_at is not null) then
      raise exception 'A test payment changed the customer totals';
    end if;
  end loop;
  if person.total_orders <> 4 or person.lifetime_value <> 90 or person.last_order_at is null then
    raise exception 'Live and older payments must still count';
  end if;

  begin
    update public.orders set test_payment = false where order_number = 'MODE-1';
    raise exception 'A test order was relabelled as a real sale';
  exception when sqlstate 'PT409' then null; end;
end $$;
rollback;

\echo Verified the payment mode on attempts and orders, and customer totals without test payments.
