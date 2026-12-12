-- Disposable test of checkout consent across real reservation and settlement.
begin;
set local role service_role;
do $$
declare
  member uuid := gen_random_uuid();
  product uuid := gen_random_uuid();
  first_attempt uuid := gen_random_uuid();
  second_attempt uuid := gen_random_uuid();
  failed_attempt uuid := gen_random_uuid();
  guest_attempt uuid := gen_random_uuid();
  site text := 'fixture/preferences';
  principal text := 'shop:customer:' || member::text || ':' || member::text;
  items jsonb := jsonb_build_array(jsonb_build_object(
    'id', product, 'slug', 'preference-test', 'quantity', 1, 'currency', 'usd', 'unitAmountMinor', 1000, 'preorder', true
  ));
  plan jsonb := jsonb_build_object(
    'order', jsonb_build_object(
      'order_number', 'PREF-1', 'customer_email', 'member@example.test', 'customer_name', 'Member',
      'shop_customer_id', member, 'shop_ownership_required', true, 'currency', 'USD', 'total', 10,
      'subtotal', 10, 'item_count', 1, 'items', '[]', 'payment_method', 'card'
    ),
    'customer', jsonb_build_object('updateProfile', true, 'marketingOptInChanged', true, 'marketingOptIn', true)
  );
begin
  insert into public.customers (id, name, email, marketing_opt_in)
    values (member, 'Member', 'member@example.test', false);
  insert into public.products (id, slug, title, price, currency, inventory, availability, publish_status, published_data)
    values (product, 'preference-test', 'Fixture', 10, 'USD', 0, 'preorder', 'published',
      '{"title":"Fixture","slug":"preference-test","price":10,"currency":"USD","inventory":0,"availability":"preorder"}');

  begin
    perform public.finance_reserve_checkout(first_attempt, site, 'stripe', repeat('1', 64), repeat('a', 64),
      'guest', 1000, 'usd', 'PREF-1', plan, items, null);
    raise exception 'A mismatched guest principal was allowed to update an account';
  exception when sqlstate 'PT409' then null;
  end;
  if (select marketing_opt_in from public.customers where id = member) is distinct from false then
    raise exception 'Rejected checkout changed the email preference';
  end if;
  perform public.finance_reserve_checkout(first_attempt, site, 'stripe', repeat('1', 64), repeat('a', 64),
    principal, 1000, 'usd', 'PREF-1', plan, items, null);
  if (select marketing_opt_in from public.customers where id = member) is distinct from true then
    raise exception 'Explicit opt-in was lost';
  end if;

  plan := jsonb_set(jsonb_set(plan, '{order,order_number}', '"PREF-2"'), '{customer,marketingOptIn}', 'false');
  perform public.finance_reserve_checkout(second_attempt, site, 'stripe', repeat('2', 64), repeat('b', 64),
    principal, 1000, 'usd', 'PREF-2', plan, items, null);
  perform public.finance_settle_checkout(site, first_attempt, 'stripe', 'cs_preference_1', 1000, 'usd', 'paid');
  if (select marketing_opt_in from public.customers where id = member) is distinct from false then
    raise exception 'A late payment replaced the newer opt-out';
  end if;

  -- A subsequent Profile choice survives reservation replay and late webhooks.
  update public.customers set marketing_opt_in = true where id = member;
  perform public.finance_reserve_checkout(second_attempt, site, 'stripe', repeat('2', 64), repeat('b', 64),
    principal, 1000, 'usd', 'PREF-2', plan, items, null);
  perform public.finance_settle_checkout(site, second_attempt, 'stripe', 'cs_preference_2', 1000, 'usd', 'paid');
  perform public.finance_settle_checkout(site, second_attempt, 'stripe', 'cs_preference_2', 1000, 'usd', 'paid');
  if (select marketing_opt_in from public.customers where id = member) is distinct from true then
    raise exception 'Replay or settlement lost a more recent Profile choice';
  end if;

  perform public.finance_reserve_checkout(failed_attempt, site, 'stripe', repeat('5', 64), repeat('e', 64),
    principal, 1000, 'usd', 'PREF-5', jsonb_set(plan, '{order,order_number}', '"PREF-5"'), items, null);
  perform public.finance_settle_checkout(site, failed_attempt, 'stripe', 'cs_preference_5', 1000, 'usd', 'failed');
  if (select marketing_opt_in from public.customers where id = member) is distinct from false then
    raise exception 'Payment failure reversed an accepted opt-out';
  end if;
  update public.customers set marketing_opt_in = true where id = member;

  plan := jsonb_set(plan #- '{customer,marketingOptInChanged}', '{order,order_number}', '"PREF-3"');
  perform public.finance_reserve_checkout(gen_random_uuid(), site, 'stripe', repeat('3', 64), repeat('c', 64),
    principal, 1000, 'usd', 'PREF-3', plan, items, null);
  plan := jsonb_set(jsonb_set(plan #- '{order,shop_customer_id}', '{order,order_number}', '"PREF-4"'), '{customer,updateProfile}', 'false');
  perform public.finance_reserve_checkout(guest_attempt, site, 'stripe', repeat('4', 64), repeat('d', 64),
    'guest', 1000, 'usd', 'PREF-4', plan, items, null);
  perform public.finance_settle_checkout(site, guest_attempt, 'stripe', 'cs_preference_4', 1000, 'usd', 'paid');
  if (select marketing_opt_in from public.customers where id = member) is distinct from true then
    raise exception 'Untouched or guest checkout changed a member preference';
  end if;
end;
$$;
rollback;
