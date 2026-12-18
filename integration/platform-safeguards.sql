set role service_role;
do $$
declare
  shopper uuid;
  initial uuid;
  generation uuid;
  affected int;
begin
  if not public.platform_site_ready() then raise exception 'Readiness failed'; end if;
  if has_function_privilege('anon', 'public.shopper_orders(uuid,text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.platform_site_ready()', 'execute')
    or has_function_privilege('anon', 'public.consume_request_limit(text,integer)', 'execute')
    then raise exception 'Browser grant'; end if;
  if not public.consume_request_limit(repeat('a',64),1) or public.consume_request_limit(repeat('a',64),1)
    or not public.consume_request_limit(repeat('b',64),1) then raise exception 'Independent rate budgets failed'; end if;

  insert into public.orders(order_number, customer_email, shop_ownership_required) values ('GUEST-SIGNUP', 'guest-signup@example.test',true);
  shopper := public.register_shop_customer('New shopper','guest-signup@example.test','first-hash',false);
  if public.shopper_orders(shopper,'guest-signup@example.test',null) <> '[]'::jsonb then raise exception 'Guest order was claimed'; end if;
  select session_version into initial from public.shop_identities where customer_id=shopper;
  if initial is null then raise exception 'Missing starting generation'; end if;
  update public.shop_identities set password_hash='second-hash' where customer_id=shopper and session_version=initial returning session_version into generation;
  if generation is null or generation=initial then raise exception 'No session rotation'; end if;
  update public.shop_identities set password_hash='third-hash' where customer_id=shopper and session_version=initial;
  get diagnostics affected = row_count;
  if affected <> 0 then raise exception 'Reset link reused'; end if;
  update public.shop_identities set disabled_at=now() where customer_id=shopper;
  update public.shop_identities set disabled_at=null where customer_id=shopper;
  if exists(select from public.shop_identities where customer_id=shopper and session_version=generation) then raise exception 'Session revived'; end if;
  if has_column_privilege(current_user, 'public.shop_identities', 'access_history', 'UPDATE')
    or not exists(select from public.shop_identities where customer_id=shopper
      and jsonb_array_length(access_history)=2
      and access_history->0->>'disabled'='false'
      and access_history->1->>'disabled'='true'
      and access_history->0->>'changedAt' is not null)
    then raise exception 'Access events must be recorded in reverse order by the trigger alone'; end if;
  insert into public.orders(order_number,customer_email) values ('LEGACY-ORDER','protected@example.test');
  begin
    perform public.register_shop_customer('Blocked','protected@example.test','password',false);
    raise exception 'Claimed a legacy account';
  exception when unique_violation then null;
  end;
end;
$$;
\echo Verified site readiness, permissions, rate limits, guest registration, legacy protection and session rotation.
