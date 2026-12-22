-- Exercise site isolation, bounded claims, leases and backoff without making
-- provider requests or touching any existing fixture rows.
begin;
insert into public.finance_checkout_attempts (
  id, site_key, provider, key_hash, request_hash, principal, amount_minor, currency,
  status, provider_reference, order_number, created_at, checkout_payload, products
)
select gen_random_uuid(), case when n = 5 then 'worker/beta' else 'worker/alpha' end,
  'stripe', 'worker-' || n, 'worker', 'guest', 300, 'zar',
  case when n = 6 then 'reserved' when n = 7 then 'paid' else 'pending' end,
  case when n <> 6 then 'cs_worker_' || n end, 'worker-' || n,
  now() - case when n = 6 then interval '59 minutes' else interval '3 hours' end,
  '{}'::jsonb, '[]'::jsonb
from generate_series(1, 7) n;

do $$
declare
  first_lease record;
  new_lease record;
  claimed integer;
begin
  if has_function_privilege('anon', 'public.finance_claim_recovery(text)', 'execute')
    or has_function_privilege('authenticated', 'public.finance_defer_recovery(text,uuid,uuid,text)', 'execute')
    or not has_function_privilege('service_role', 'public.finance_claim_recovery(text)', 'execute') then
    raise exception 'Incorrect recovery grants';
  end if;
  select * into strict first_lease from public.finance_claim_recovery('worker/alpha') limit 1;
  select count(*) into claimed from public.finance_checkout_attempts where site_key = 'worker/alpha' and recovery_lease is not null;
  if claimed <> 3 then raise exception 'Expected a bounded batch of three'; end if;
  if (select count(*) from public.finance_claim_recovery('worker/alpha')) <> 1
    or (select count(*) from public.finance_claim_recovery('worker/alpha')) <> 0 then
    raise exception 'Duplicate or missing work';
  end if;
  if exists (select from public.finance_checkout_attempts where site_key like 'worker/%'
    and (site_key = 'worker/beta' or status <> 'pending') and recovery_lease is not null) then
    raise exception 'Claimed wrong site, final attempt or early unbound hold';
  end if;
  update public.finance_checkout_attempts set recovery_after = now() - interval '1 second' where id = first_lease.attempt_id;
  select * into strict new_lease from public.finance_claim_recovery('worker/alpha');
  perform public.finance_defer_recovery('worker/alpha', first_lease.attempt_id, first_lease.lease_id, 'credentials');
  perform public.finance_defer_recovery('worker/beta', new_lease.attempt_id, new_lease.lease_id, 'mismatch');
  if not exists (select from public.finance_checkout_attempts where id = first_lease.attempt_id
    and recovery_lease = new_lease.lease_id and recovery_count = 2 and recovery_issue is null) then
    raise exception 'Late or wrong-site completion changed a lease';
  end if;
  perform public.finance_defer_recovery('worker/alpha', new_lease.attempt_id, new_lease.lease_id, 'unavailable');
  if not exists (select from public.finance_checkout_attempts where id = first_lease.attempt_id
    and recovery_after = now() + interval '10 minutes' and recovery_issue = 'unavailable' and recovery_lease is null
    and status = 'pending') then raise exception 'Retry changed the payment or did not defer it'; end if;
  -- An open attempt's issue ends with it. On an ended attempt it would ask for a person.
  perform public.finance_settle_checkout(site_key, id, provider, provider_reference, amount_minor, currency, 'expired')
    from public.finance_checkout_attempts where id = first_lease.attempt_id;
  if not exists (select from public.finance_checkout_attempts where id = first_lease.attempt_id
    and status = 'expired' and recovery_issue is null) then raise exception 'An unpaid attempt kept its issue'; end if;
end;
$$;
rollback;
