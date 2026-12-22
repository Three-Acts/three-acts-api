-- An attempt ends once. A payment after that is kept for an administrator, and
-- an administrator can end an attempt without releasing its stock twice.
begin;

create function pg_temp.reserve(payment uuid, number text, item uuid, code uuid default null) returns void language sql as $$
  select public.finance_reserve_checkout(payment, 'fixture/late', 'fixture', md5(number) || md5(number), repeat('a', 64), 'late:' || number, 2500, 'zar', number,
    jsonb_build_object('mode', 'live', 'customer', '{"updateProfile":false,"marketingOptIn":false}'::jsonb,
      'order', jsonb_build_object('order_number', number, 'customer_email', 'late@example.test', 'customer_name', 'Late',
        'payment_method', 'card', 'currency', 'ZAR', 'total', 25, 'subtotal', 25, 'item_count', 1, 'items', '[]', 'customer_phone', '555'),
      'discount', case when code is not null then '{"code":"LATE","kind":"fixed_amount","amount":0,"minimumSubtotal":0}'::jsonb end),
    jsonb_build_array(jsonb_build_object('id', item, 'slug', 'late', 'unitAmountMinor', 2500, 'currency', 'zar', 'quantity', 1, 'preorder', false)), code);
$$;
create function pg_temp.settle(payment uuid, reference text, outcome text) returns jsonb language sql as $$
  select public.finance_settle_checkout('fixture/late', payment, 'fixture', reference, 2500, 'zar', outcome);
$$;
create function pg_temp.close(payment uuid, actor text, reference text default null, issue text default null, site text default 'fixture/late', payable timestamptz default null) returns jsonb language sql as $$
  select public.finance_close_checkout(site, payment, actor, reference, issue, payable);
$$;
-- Moves the fixture's clock: attempts began ten minutes ago, and a claimed one is due again.
create function pg_temp.pass_time(numbers text) returns void language sql security definer as $$
  update public.finance_checkout_attempts set
    created_at = now() - interval '10 minutes', recovery_after = case when recovery_count > 0 then now() end
  where order_number like numbers;
$$;
create function pg_temp.ended(number text, age interval) returns void language sql security definer as $$
  update public.finance_checkout_attempts set updated_at = now() - age where order_number = number;
$$;
create function pg_temp.refused(statement text, expected text) returns void language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlstate = expected then return; end if;
    raise;
  end;
  raise exception 'Accepted: %', statement;
end $$;

set local role service_role;
do $$
declare
  site text := 'fixture/late';
  item uuid := gen_random_uuid();
  promo uuid := gen_random_uuid();
  expired uuid := gen_random_uuid();
  closed uuid := gen_random_uuid();
  paid uuid := gen_random_uuid();
  refused uuid := gen_random_uuid();
  wrong uuid := gen_random_uuid();
  shared uuid := gen_random_uuid();
  watched uuid;
  outcome text;
  row jsonb;
  again jsonb;
begin
  insert into public.products (id, slug, title, price, currency, inventory, availability, publish_status, published_data)
    values (item, 'late', 'Late', 25, 'ZAR', 9, 'in_stock', 'published',
      '{"title":"Late","slug":"late","price":25,"currency":"ZAR","inventory":9,"availability":"in_stock"}');
  insert into public.discount_codes (id, code, discount_type, amount, minimum_subtotal, active, times_used, usage_limit)
    values (promo, 'LATE', 'fixed_amount', 0, 0, true, 0, 5);

  -- Paid after it expired or failed: kept, never an order, stock untouched.
  perform pg_temp.reserve(expired, 'LATE-1', item);
  row := pg_temp.settle(expired, 'late_1', 'expired');
  if row->'unpaid_order' <> '{"customer_name":"Late","customer_email":"late@example.test","items":"[]"}'::jsonb or row->'checkout_payload' <> '{}'::jsonb
  then raise exception 'An unpaid checkout kept too much or too little: %', row->'unpaid_order'; end if;
  if (select inventory from public.products where id = item) <> 9 then raise exception 'Expiry kept the stock'; end if;
  again := pg_temp.settle(expired, 'late_1', 'failed');
  if again->>'status' <> 'expired' or again->>'late_payment_at' is not null then raise exception 'A second unpaid result changed the first'; end if;
  perform pg_temp.refused(format('select pg_temp.settle(%L, ''another'', ''paid'')', expired), 'PT409');
  perform pg_temp.refused(format('select public.finance_handle_late_payment(%L, %L, ''admin@example.test'')', site, expired), 'PT409');
  row := pg_temp.settle(expired, 'late_1', 'paid');
  if row->>'status' <> 'expired' or row->>'recovery_issue' <> 'late_payment' or row->>'late_payment_at' is null
    or row->>'provider_reference' <> 'late_1' or exists (select from public.orders where payment_attempt_id = expired)
    or (select inventory from public.products where id = item) <> 9
  then raise exception 'A late payment was not kept for review'; end if;
  if row->'unpaid_order'->>'customer_email' <> 'late@example.test' or row->>'order_number' <> 'LATE-1' or row->>'amount_minor' <> '2500'
  then raise exception 'A late payment lost whose order it was for'; end if;
  if pg_temp.settle(expired, 'late_1', 'paid') <> row then raise exception 'A repeated late payment changed the record'; end if;

  -- Handling it names the first person and stays handled when the notice repeats.
  perform pg_temp.refused(format('select public.finance_handle_late_payment(%L, %L, ''  '')', site, expired), 'PT400');
  perform pg_temp.refused(format('select public.finance_handle_late_payment(''fixture/other'', %L, ''admin@example.test'')', expired), 'PT404');
  row := public.finance_handle_late_payment(site, expired, 'admin@example.test');
  if row->>'unpaid_order' is not null then raise exception 'A handled payment still names its customer'; end if;
  if row->>'late_payment_handled_by' <> 'admin@example.test' or row->>'late_payment_handled_at' is null or row->>'recovery_issue' is not null
  then raise exception 'Handling a late payment was not recorded'; end if;
  if public.finance_handle_late_payment(site, expired, 'second@example.test') <> row or pg_temp.settle(expired, 'late_1', 'paid') <> row
  then raise exception 'A handled late payment was reopened or reassigned'; end if;

  -- A refused payment is listed only once its attempt has ended, and a matching one replaces it.
  -- An open attempt remembers the last amount that didn't match, and nothing else.
  perform pg_temp.reserve(refused, 'LATE-4', item);
  select to_jsonb(a) into row from public.finance_checkout_attempts a where id = refused;
  perform public.finance_flag_payment(site, refused, 'late_4', 'mismatch', 2000, 'zar');
  perform public.finance_flag_payment(site, refused, 'late_4', 'credentials', 1, 'usd');
  perform public.finance_flag_payment('fixture/other', refused, 'late_4', 'mismatch', 1, 'usd');
  if (select to_jsonb(a) from public.finance_checkout_attempts a where id = refused) <> row || '{"reported_minor":2000,"reported_currency":"zar"}'
  then raise exception 'An open attempt was flagged'; end if;
  row := pg_temp.settle(refused, 'late_4', 'expired');
  perform public.finance_flag_payment('fixture/other', refused, 'late_4', 'mismatch');
  perform public.finance_flag_payment(site, refused, 'late_4', 'unavailable');
  if (select to_jsonb(a) from public.finance_checkout_attempts a where id = refused) <> row then raise exception 'An unrelated report flagged an attempt'; end if;
  perform public.finance_flag_payment(site, refused, 'late_4', 'mismatch', 2100, 'zar');
  perform public.finance_flag_payment(site, refused, 'late_4', 'mismatch', 2200, 'zar');
  perform public.finance_flag_payment(site, refused, 'late_4', 'credentials');
  select to_jsonb(a) into row from public.finance_checkout_attempts a where id = refused;
  if row->>'reported_minor' <> '2100' then raise exception 'The amount no longer belongs to the payment under review'; end if;
  if row->>'status' <> 'expired' or row->>'recovery_issue' <> 'mismatch' or row->>'late_payment_at' is null
    or (select inventory from public.products where id = item) <> 9
  then raise exception 'A refused payment was not kept for review'; end if;
  if pg_temp.settle(refused, 'late_4', 'paid')->>'recovery_issue' <> 'late_payment' then raise exception 'A matching payment was not recognised'; end if;
  row := public.finance_handle_late_payment(site, refused, 'admin@example.test');
  perform public.finance_flag_payment(site, refused, 'late_4', 'mismatch', 1, 'zar');
  if row->>'recovery_issue' is not null or (select to_jsonb(a) from public.finance_checkout_attempts a where id = refused) <> row
  then raise exception 'A handled payment was listed again'; end if;

  -- An administrator may close a fresh attempt without a reference. The API may not.
  perform pg_temp.reserve(closed, 'LATE-2', item, promo);
  if (select inventory from public.products where id = item) <> 8 or (select times_used from public.discount_codes where id = promo) <> 1
  then raise exception 'The fixture did not hold stock and a discount'; end if;
  perform pg_temp.refused(format('select pg_temp.settle(%L, null, ''expired'')', closed), 'PT409');
  perform pg_temp.refused(format('select pg_temp.close(%L, null)', closed), 'PT400');
  perform pg_temp.refused(format('select pg_temp.close(%L, ''admin@example.test'', site => ''fixture/other'')', closed), 'PT404');
  row := pg_temp.close(closed, 'admin@example.test');
  if row->>'status' <> 'expired' or row->>'closed_by' <> 'admin@example.test' or row->>'closed_at' is null
    or row->'checkout_payload' <> '{}'::jsonb or (select inventory from public.products where id = item) <> 9
    or (select times_used from public.discount_codes where id = promo) <> 0
  then raise exception 'Closing did not release the stock and discount'; end if;
  if pg_temp.close(closed, 'second@example.test') <> row or (select inventory from public.products where id = item) <> 9
  then raise exception 'Closing twice released stock twice or changed who did it'; end if;
  -- The payment page was still open. Its session and payment arrive afterwards.
  row := public.finance_record_session(site, closed, 'fixture', 'late_2', 2500, 'zar', 'https://pay.example.test');
  if row->>'status' <> 'expired' or row->>'redirect_url' is not null then raise exception 'A closed attempt was reopened'; end if;
  row := pg_temp.settle(closed, 'late_2', 'paid');
  if row->>'status' <> 'expired' or row->>'recovery_issue' <> 'late_payment' or row->>'provider_reference' <> 'late_2'
    or row->>'closed_by' <> 'admin@example.test' or exists (select from public.orders where payment_attempt_id = closed)
  then raise exception 'A payment after closing was lost or became an order'; end if;

  -- The website reports money that can't be accepted: the attempt ends, and a person has to look.
  perform pg_temp.reserve(wrong, 'LATE-5', item, promo);
  perform public.finance_flag_payment(site, wrong, 'late_5', 'mismatch', 900, 'zar');
  row := pg_temp.close(wrong, 'admin@example.test', 'late_5', 'mismatch');
  if row->>'reported_minor' <> '900' or row->'unpaid_order'->>'customer_name' <> 'Late' then raise exception 'Closing forgot what was reported or for whom'; end if;
  if row->>'status' <> 'expired' or row->>'closed_by' <> 'admin@example.test' or row->>'recovery_issue' <> 'mismatch'
    or row->>'provider_reference' <> 'late_5' or row->>'late_payment_at' is null or exists (select from public.orders where payment_attempt_id = wrong)
    or (select inventory from public.products where id = item) <> 9 or (select times_used from public.discount_codes where id = promo) <> 0
  then raise exception 'A payment that can''t be accepted kept its stock or was not listed'; end if;
  if pg_temp.close(wrong, 'second@example.test', 'late_5', 'mismatch') <> row or (select inventory from public.products where id = item) <> 9
  then raise exception 'Closing it again changed something'; end if;
  if public.finance_handle_late_payment(site, wrong, 'admin@example.test')->>'recovery_issue' is not null then raise exception 'It could not be handled'; end if;

  -- A website may name a payment that already belongs to another attempt. It never
  -- settles this one, but it can't keep it open or off the list either.
  perform pg_temp.reserve(shared, 'LATE-6', item);
  foreach outcome in array array['paid', 'expired'] loop
    perform pg_temp.refused(format('select pg_temp.settle(%L, ''late_5'', %L)', shared, outcome), 'PT409');
  end loop;
  row := pg_temp.close(shared, 'admin@example.test', 'late_5');
  if row->>'status' <> 'expired' or row->>'provider_reference' is not null or (select inventory from public.products where id = item) <> 9
  then raise exception 'Another attempt''s payment kept a checkout open'; end if;
  perform pg_temp.refused(format('select pg_temp.settle(%L, ''late_5'', ''paid'')', shared), 'PT409');
  perform public.finance_flag_payment(site, shared, 'late_5', 'mismatch');
  if not exists (select from public.finance_checkout_attempts where id = shared and recovery_issue = 'mismatch' and provider_reference is null)
    or (select provider_reference from public.finance_checkout_attempts where id = wrong) <> 'late_5'
  then raise exception 'Another attempt''s payment was not left to a person'; end if;
  perform public.finance_handle_late_payment(site, shared, 'admin@example.test');

  -- While the payment page may still be open, the scheduled check asks about a
  -- closed attempt at once and again, until the provider's final answer or its time.
  for outcome in select unnest(array['expired', 'failed', 'paid', 'mismatch']) loop
    watched := gen_random_uuid();
    perform pg_temp.reserve(watched, 'LATE-' || outcome, item);
    if exists (select from public.finance_claim_recovery(site)) then raise exception 'A fresh open attempt was checked'; end if;
    row := pg_temp.close(watched, 'admin@example.test', payable => now() + interval '40 minutes');
    if row->>'payable_until' is null or row->>'recovery_issue' is not null then raise exception 'Closing forgot the open payment page'; end if;
    if (select array_agg(attempt_id) from public.finance_claim_recovery(site)) is distinct from array[watched] then raise exception 'A payable attempt was not checked'; end if;
    if exists (select from public.finance_claim_recovery(site)) then raise exception 'Two workers checked it at once'; end if;
    perform public.finance_record_session(site, watched, 'fixture', 'late_' || outcome, 2500, 'zar', null);
    if (select payable_until from public.finance_checkout_attempts where id = watched) is null then raise exception 'An open page ended the checks'; end if;
    if outcome = 'mismatch' then perform public.finance_flag_payment(site, watched, 'late_mismatch', outcome);
    else perform pg_temp.settle(watched, 'late_' || outcome, outcome); end if;
    if not exists (select from public.finance_checkout_attempts where id = watched and status = 'expired' and payable_until is null
      and recovery_issue is not distinct from case outcome when 'paid' then 'late_payment' when 'mismatch' then 'mismatch' end)
    then raise exception 'The final answer % did not end the checks', outcome; end if;
  end loop;
  watched := gen_random_uuid();
  perform pg_temp.reserve(watched, 'LATE-over', item);
  perform pg_temp.close(watched, 'admin@example.test', payable => now());
  if exists (select from public.finance_claim_recovery(site)) then raise exception 'A closed attempt was checked after its time'; end if;
  if (select inventory from public.products where id = item) <> 9 then raise exception 'Closed attempts kept stock'; end if;

  -- Closed and open attempts take turns: after three runs, nine attempts were checked once each.
  for turn in 1..9 loop
    watched := gen_random_uuid();
    perform pg_temp.reserve(watched, 'LATE-turn-' || turn, item);
    perform public.finance_record_session(site, watched, 'fixture', 'late_turn_' || turn, 2500, 'zar', null);
    if turn <= 6 then perform pg_temp.close(watched, 'admin@example.test', payable => now() + interval '40 minutes'); end if;
  end loop;
  for turn in 1..3 loop
    perform pg_temp.pass_time('LATE-turn-%');
    perform public.finance_claim_recovery(site);
  end loop;
  if exists (select from public.finance_checkout_attempts where order_number like 'LATE-turn-%' and recovery_count <> 1)
  then raise exception 'Some attempts were checked again before the others had a turn'; end if;
  for watched in select id from public.finance_checkout_attempts where order_number like 'LATE-turn-%' loop
    perform pg_temp.settle(watched, (select provider_reference from public.finance_checkout_attempts where id = watched), 'expired');
  end loop;

  -- Nobody paid: the customer's details go 30 days after the checkout ended. Money that
  -- still needs a person keeps them. One shop's check leaves another's alone.
  perform pg_temp.ended('LATE-turn-1', interval '30 days 1 minute');
  perform pg_temp.ended('LATE-turn-2', interval '29 days 23 hours');
  perform pg_temp.ended('LATE-paid', interval '40 days');
  perform public.finance_claim_recovery('fixture/other');
  if (select unpaid_order from public.finance_checkout_attempts where order_number = 'LATE-turn-1') is null
  then raise exception 'Another shop''s check cleared these details'; end if;
  perform public.finance_claim_recovery(site);
  if (select array_agg(order_number order by order_number) from public.finance_checkout_attempts
    where order_number in ('LATE-turn-1', 'LATE-turn-2', 'LATE-paid') and unpaid_order->>'customer_email' = 'late@example.test')
    is distinct from array['LATE-paid', 'LATE-turn-2']
  then raise exception 'Details of unpaid checkouts were kept too long or cleared too soon'; end if;

  -- A paid attempt is final: it can't be closed, and has no late payment.
  perform pg_temp.reserve(paid, 'LATE-3', item);
  perform pg_temp.settle(paid, 'late_3', 'paid');
  perform pg_temp.refused(format('select pg_temp.close(%L, ''admin@example.test'')', paid), 'PT409');
  perform pg_temp.refused(format('select public.finance_handle_late_payment(%L, %L, ''admin@example.test'')', site, paid), 'PT409');
  perform pg_temp.refused(format('select pg_temp.settle(%L, ''late_3'', ''expired'')', paid), 'PT409');
  if (select unpaid_order from public.finance_checkout_attempts where id = paid) is not null then raise exception 'A paid checkout kept a second copy of its customer'; end if;
  if pg_temp.settle(paid, 'late_3', 'paid')->>'late_payment_at' is not null or (select inventory from public.products where id = item) <> 8
    or (select count(*) from public.orders where payment_attempt_id = paid) <> 1
  then raise exception 'A paid attempt changed after it was settled'; end if;
end $$;

reset role;
do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated', 'outside_client'] loop
    if has_function_privilege(role_name, 'public.finance_close_checkout(text,uuid,text,text,text,timestamptz)', 'EXECUTE')
      or has_function_privilege(role_name, 'public.finance_flag_payment(text,uuid,text,text,bigint,text)', 'EXECUTE')
      or has_function_privilege(role_name, 'public.finance_handle_late_payment(text,uuid,text)', 'EXECUTE')
    then raise exception 'Unexpected access to payment decisions for %', role_name; end if;
  end loop;
end $$;
rollback;

\echo Verified late and refused payments, closing by hand, single stock release and who acted.
