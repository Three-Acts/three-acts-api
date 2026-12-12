-- Disposable PostgreSQL, with commerce migrations installed.
begin;
set local role service_role;
do $$
declare
  first_id uuid := gen_random_uuid();
  second_id uuid := gen_random_uuid();
  code_id uuid := gen_random_uuid();
  attempt_id uuid := gen_random_uuid();
  plan jsonb := '{
    "order":{"order_number":"OPTION-1","currency":"USD","customer_email":"edition@example.test","total":19},
    "customer":{"updateProfile":false,"marketingOptIn":false},
    "discount":{"code":"EDITIONS","kind":"fixed_amount","amount":1,"minimumSubtotal":0}
  }';
  selection jsonb := jsonb_build_array(
    jsonb_build_object('id', first_id, 'slug', 'solo', 'sku', 'SOLO', 'unitAmountMinor', 1000, 'currency', 'usd', 'quantity', 1, 'preorder', false),
    jsonb_build_object('id', second_id, 'slug', 'team', 'sku', 'TEAM', 'unitAmountMinor', 1000, 'currency', 'usd', 'quantity', 1, 'preorder', false)
  );
begin
  insert into public.products (id, slug, sku, title, price, currency, inventory, availability, publish_status, published_data)
  values
    (first_id, 'solo', 'SOLO', 'Solo', 10, 'USD', 1, 'low_stock', 'published',
      '{"slug":"solo","sku":"SOLO","price":10,"currency":"USD","inventory":1,"availability":"low_stock"}'),
    (second_id, 'team', 'OTHER', 'Replacement', 10, 'USD', 2, 'low_stock', 'published',
      '{"slug":"team","sku":"OTHER","price":10,"currency":"USD","inventory":2,"availability":"low_stock"}');
  insert into public.discount_codes (id, code, discount_type, amount, minimum_subtotal, usage_limit, times_used, active)
  values (code_id, 'EDITIONS', 'fixed_amount', 1, 0, 1, 0, true);

  begin
    perform public.finance_reserve_checkout(attempt_id, 'fixture/shop', 'stripe', repeat('d', 64), repeat('a', 64),
      'guest', 1900, 'usd', 'OPTION-1', plan, selection, code_id);
    raise exception 'Accepted a replacement at the same price and slug';
  exception when sqlstate 'PT409' then
    if sqlerrm not like 'The selected product changed%' then raise; end if;
  end;
  if exists (select from public.finance_checkout_attempts where id = attempt_id)
    or exists (select from public.orders where order_number = 'OPTION-1')
    or (select times_used from public.discount_codes where id = code_id) <> 0
    or (select inventory from public.products where id = first_id) <> 1
    or (select published_data->>'inventory' from public.products where id = second_id) <> '2'
  then raise exception 'Selection conflict must roll back all effects'; end if;

  update public.products set sku = 'TEAM', published_data = published_data || '{"sku":"TEAM"}' where id = second_id;
  perform public.finance_reserve_checkout(attempt_id, 'fixture/shop', 'stripe', repeat('d', 64), repeat('a', 64),
    'guest', 1900, 'usd', 'OPTION-1', plan, selection, code_id);
  if (select products from public.finance_checkout_attempts where id = attempt_id) is distinct from selection
    or (select times_used from public.discount_codes where id = code_id) <> 1
    or (select inventory from public.products where id = first_id) <> 0
    or (select inventory from public.products where id = second_id) <> 1
  then raise exception 'The original editions must reserve independently'; end if;
end;
$$;
rollback;
