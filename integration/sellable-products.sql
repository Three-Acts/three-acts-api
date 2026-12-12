-- A product edited down from five units can sell one. Releasing restores
-- the independent counts. A stale editor must not put reserved stock back.
begin;
set local role service_role;
do $$
declare
  product_id uuid := gen_random_uuid();
  attempt_id uuid := gen_random_uuid();
  item jsonb := jsonb_build_object('id', product_id, 'slug', 'inventory-hold', 'unitAmountMinor', 34999, 'currency', 'usd', 'quantity', 1, 'preorder', false);
  plan jsonb := '{"customer":{"updateProfile":false,"marketingOptIn":false},"order":{"order_number":"INV-HOLD","customer_email":"buyer@example.test","currency":"USD","total":349.99}}';
  stale timestamptz;
begin
  if public.cms_discount_key(U&'\FEFF\0009Stra\00DFe \00A0') <> 'STRASSE'
    or public.cms_discount_key(' save10 ') <> 'SAVE10'
  then raise exception 'Discount key differs from authoring'; end if;
  insert into public.discount_codes(code) values ('SAVE10');
  begin
    insert into public.discount_codes(code) values (' save10 ');
    raise exception 'Storage accepted a noncanonical code';
  exception when check_violation then null;
  end;

  insert into public.products(id, title, slug, inventory, availability, price, currency, publish_status, published_data, updated_at)
    values (product_id, 'New draft', 'inventory-hold', 1, 'in_stock', 350, 'USD', 'draft',
      '{"title":"Live","slug":"inventory-hold","inventory":5,"availability":"in_stock","price":349.99,"currency":"USD"}', now() - interval '1 minute')
    returning updated_at into stale;
  begin
    update public.products set inventory = 2.5 where id = product_id;
    raise exception 'Storage accepted fractional inventory';
  exception when check_violation then null;
  end;
  begin
    update public.products set price = 349.999 where id = product_id;
    raise exception 'Storage accepted a fractional cent';
  exception when check_violation then null;
  end;
  perform public.finance_reserve_checkout(attempt_id, 'fixture/inventory', 'stripe', repeat('1',64), repeat('a',64),
    'guest', 34999, 'usd', 'INV-HOLD', plan, jsonb_build_array(item), null);
  update public.products set inventory = 1 where id = product_id and updated_at = stale;
  if found or not exists (select from public.products where id = product_id and inventory = 0 and published_data->>'inventory' = '4')
  then raise exception 'Stale editor overwrote reserved inventory'; end if;
  begin
    perform public.finance_reserve_checkout(gen_random_uuid(), 'fixture/inventory', 'stripe', repeat('2',64), repeat('b',64),
      'guest', 34999, 'usd', 'INV-HOLD', plan, jsonb_build_array(item), null);
    raise exception 'The final unit was sold twice';
  exception when sqlstate 'PT409' then null;
  end;
  perform public.finance_settle_checkout('fixture/inventory', attempt_id, 'stripe', 'cs_inventory', 34999, 'usd', 'expired');
  perform public.finance_settle_checkout('fixture/inventory', attempt_id, 'stripe', 'cs_inventory', 34999, 'usd', 'expired');
  if not exists (select from public.products where id = product_id and inventory = 1 and published_data->>'inventory' = '5' and published_data->>'title' = 'Live')
  then raise exception 'Release failed to restore the independent counts'; end if;
  update public.products set publish_status = 'queued_to_publish' where id = product_id;
  perform public.cms_publish_products();
  if not exists (select from public.products where id = product_id and inventory = 1 and published_data->>'inventory' = '1' and published_data->>'title' = 'New draft')
  then raise exception 'Publication lost the saved working count'; end if;
end $$;
rollback;
