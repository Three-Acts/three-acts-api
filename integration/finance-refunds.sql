-- Isolated paid guest, recovered from the order even if the tab was closed.
begin;
set local role service_role;

-- Exercise the support runbook's unique match, including a repeated
-- purchase using the same email, local payment date, amount and site.
create temporary view recoverable_reference as
  select min(o.order_number) as order_number
  from public.orders o join public.finance_checkout_attempts a on a.id = o.payment_attempt_id
  where a.site_key = 'fixture/refunds' and a.principal = 'guest' and a.status = 'paid'
    and a.provider_reference is not null and o.order_number = a.order_number and o.shop_customer_id is null
    and o.customer_email = 'refund@example.test' and o.placed_at::date = current_date
    and o.currency = 'USD' and o.total = 25
  having count(*) = 1;

do $$
declare
  payment uuid := gen_random_uuid();
  another uuid := gen_random_uuid();
  product uuid := gen_random_uuid();
  site text := 'fixture/refunds';
  session_id text := 'cs_refund_test';
  lines text := '[{"slug":"licence-pro","sku":"PRO","title":"Pro licence","quantity":1,"unitPrice":25,"lineTotal":25,"currency":"USD"}]';
  plan jsonb := jsonb_build_object('customer', '{"updateProfile":false,"marketingOptIn":false}'::jsonb,
    'order', jsonb_build_object('order_number', 'REF-1', 'customer_email', 'refund@example.test',
      'customer_name', 'Refund fixture', 'payment_method', 'card', 'currency', 'USD', 'total', 25,
      'subtotal', 25, 'item_count', 1, 'items', lines));
  result jsonb;
begin
  if has_table_privilege(current_user, 'public.finance_refunds', 'insert, update, delete')
    or has_function_privilege('anon', 'public.finance_record_refund(text,uuid,text,text,bigint,text,text,bigint,text)', 'execute')
    or has_function_privilege('authenticated', 'public.finance_record_refund(text,uuid,text,text,bigint,text,text,bigint,text)', 'execute')
  then raise exception 'An untrusted role could modify the refund ledger'; end if;

  insert into public.products (id, slug, title, price, currency, inventory, availability, publish_status, published_data)
    values (product, 'licence-pro', 'Pro licence', 25, 'USD', 2, 'low_stock', 'published',
      '{"title":"Pro licence","slug":"licence-pro","price":25,"currency":"USD","inventory":2,"availability":"low_stock"}');
  perform public.finance_reserve_checkout(payment, site, 'stripe', repeat('d', 64), repeat('e', 64),
    'guest', 2500, 'usd', 'REF-1', plan, jsonb_build_array(jsonb_build_object(
      'id', product, 'slug', 'licence-pro', 'unitAmountMinor', 2500, 'currency', 'usd', 'quantity', 1, 'preorder', false)), null);

  begin
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_A', 300, 'succeeded');
    raise exception 'Unsettled refund accepted';
  exception when sqlstate 'PT409' then null; end;
  if exists (select from recoverable_reference) then raise exception 'Pending order was disclosed'; end if;
  for i in 1..2 loop
    perform public.finance_settle_checkout(site, payment, 'stripe', session_id, 2500, 'usd', 'paid');
    if (select order_number from recoverable_reference) is distinct from 'REF-1' then
      raise exception 'Support could not recover one stable reference after tab closure';
    end if;
  end loop;
  update public.orders set status = 'shipped' where payment_attempt_id = payment;
  begin
    perform public.finance_record_refund(site, payment, 'stripe', 'cs_wrong', 2500, 'usd', 're_A', 300, 'succeeded');
    raise exception 'Different payment reference accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'eur', 're_A', 300, 'succeeded');
    raise exception 'Different currency accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    update public.orders set refunded_total = 3, payment_status = 'partially_refunded' where payment_attempt_id = payment;
    raise exception 'Manual refund accepted';
  exception when sqlstate 'PT409' then null; end;

  for i in 1..2 loop
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_A', 300, 'succeeded');
  end loop;
  if not exists (select from public.orders where payment_attempt_id = payment and refunded_total = 3
    and payment_status = 'partially_refunded' and status = 'shipped' and items = lines)
  then raise exception 'Partial refund changed fulfilment, lines or returned the wrong amount'; end if;
  begin
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_A', 301, 'succeeded');
    raise exception 'Inconsistent replay accepted';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_B', 2201, 'succeeded');
    raise exception 'Over-refund accepted';
  exception when sqlstate 'PT409' then null; end;
  for i in 1..2 loop
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_B', 2200, 'succeeded');
    result := public.finance_settle_checkout(site, payment, 'stripe', session_id, 2500, 'usd', 'paid');
  end loop;
  if result->>'status' <> 'paid' or result->>'refunded_minor' <> '2500'
    or (select count(*) from public.orders where payment_attempt_id = payment and order_number = 'REF-1'
      and refunded_total = 25 and status = 'refunded' and payment_status = 'refunded' and total = 25
      and items = lines and shop_customer_id is null) <> 1
    or (select inventory from public.products where id = product) <> 1
  then raise exception 'Full refund or paid replay changed purchase or stock'; end if;

  for i in 1..2 loop
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_B', 2200, 'failed');
    perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_B', 2200, 'succeeded');
  end loop;
  if not exists (select from public.orders where payment_attempt_id = payment and refunded_total = 3
    and payment_status = 'partially_refunded' and status = 'shipped')
  then raise exception 'Reversal failed to restore original fulfilment or stale success won'; end if;
  perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_A', 300, 'canceled');
  perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_C', 2500, 'failed');
  perform public.finance_record_refund(site, payment, 'stripe', session_id, 2500, 'usd', 're_C', 2500, 'succeeded');
  if not exists (select from public.orders where payment_attempt_id = payment and refunded_total = 0
    and payment_status = 'paid' and status = 'shipped')
  then raise exception 'Failed or canceled refund still counted'; end if;

  perform public.finance_reserve_checkout(another, site, 'stripe', repeat('f', 64), repeat('e', 64),
    'guest', 2500, 'usd', 'REF-2', jsonb_set(plan, '{order,order_number}', '"REF-2"'),
    jsonb_build_array(jsonb_build_object('id', product, 'slug', 'licence-pro',
      'unitAmountMinor', 2500, 'currency', 'usd', 'quantity', 1, 'preorder', false)), null);
  perform public.finance_settle_checkout(site, another, 'stripe', 'cs_another', 2500, 'usd', 'paid');
  if exists (select from recoverable_reference) then
    raise exception 'Support chose between two matches instead of escalating';
  end if;
end $$;

reset role;
do $$
begin
  if (select count(*) from public.finance_refunds r join public.finance_checkout_attempts a
    on a.id = r.attempt_id where a.site_key = 'fixture/refunds') <> 3
  then raise exception 'Expected exactly one ledger row per refund'; end if;
end $$;
rollback;
