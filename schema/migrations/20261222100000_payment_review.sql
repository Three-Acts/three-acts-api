-- Whoever reviews a payment sees whose order it was for, and what the provider
-- reported when that is another amount. Details that nobody needs any more are
-- cleared. No payment rule changes.
begin;

alter table public.finance_checkout_attempts
  -- Who tried to order what, once a checkout ended unpaid.
  add column if not exists unpaid_order jsonb,
  add column if not exists reported_minor bigint,
  add column if not exists reported_currency text;

-- Settlement empties the checkout details. A late payment still needs a person
-- who knows whom to contact, so the name, email and items stay until then.
create or replace function public.finance_keep_unpaid_order()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.unpaid_order := jsonb_build_object(
    'customer_name', old.checkout_payload->'order'->'customer_name',
    'customer_email', old.checkout_payload->'order'->'customer_email',
    'items', old.checkout_payload->'order'->'items');
  return new;
end;
$$;

create or replace trigger finance_unpaid_order before update of status on public.finance_checkout_attempts
  for each row when (old.status in ('reserved', 'pending') and new.status in ('failed', 'expired'))
  execute function public.finance_keep_unpaid_order();

create index if not exists finance_unpaid_order_idx
  on public.finance_checkout_attempts (site_key, updated_at)
  where unpaid_order is not null and recovery_issue is null;

-- Unchanged except that the scheduled check also clears the customer's details,
-- 30 days after a checkout ended. A late payment sets an issue, and its details
-- stay until somebody has handled it.
create or replace function public.finance_claim_recovery(p_site_key text)
returns table(attempt_id uuid, provider_name text, lease_id uuid)
language sql security definer set search_path = '' as $$
  update public.finance_checkout_attempts set unpaid_order = null
  where id in (
    select id from public.finance_checkout_attempts
    where site_key = p_site_key and unpaid_order is not null and recovery_issue is null
      and updated_at < now() - interval '30 days'
    order by updated_at limit 100 for update skip locked
  );
  with due as (
    select id from public.finance_checkout_attempts
    where site_key = p_site_key and (recovery_after is null or recovery_after <= now())
      and (payable_until > now() or (status in ('reserved', 'pending')
        and created_at <= now() - case when provider_reference is null
          then interval '1 hour' else interval '5 minutes' end))
    order by coalesce(recovery_after, created_at), id
    limit 3 for update skip locked
  )
  update public.finance_checkout_attempts a
  set recovery_lease = gen_random_uuid(),
      recovery_count = a.recovery_count + 1,
      recovery_after = now() + interval '2 minutes'
  from due
  where a.id = due.id and a.site_key = p_site_key
  returning a.id, a.provider, a.recovery_lease;
$$;

-- Unchanged except for the reported amount. An open attempt only gets that. On
-- an ended one it stays with the first payment that didn't match.
drop function if exists public.finance_flag_payment(text, uuid, text, text);
create or replace function public.finance_flag_payment(
  p_site_key text, p_id uuid, p_reference text, p_issue text, p_reported_minor bigint default null, p_reported_currency text default null
) returns void language sql security definer set search_path = '' as $$
  update public.finance_checkout_attempts set reported_minor = p_reported_minor, reported_currency = p_reported_currency
  where id = p_id and site_key = p_site_key and p_issue = 'mismatch' and p_reported_minor is not null
    and late_payment_handled_at is null
    and (status in ('reserved', 'pending') or (status in ('failed', 'expired') and recovery_issue is null));
  update public.finance_checkout_attempts a set
    provider_reference = coalesce(a.provider_reference, (select p_reference where not exists (
      select from public.finance_checkout_attempts where provider = a.provider and provider_reference = p_reference))),
    late_payment_at = coalesce(late_payment_at, now()), recovery_issue = p_issue, payable_until = null, updated_at = now()
  where id = p_id and site_key = p_site_key and status in ('failed', 'expired')
    and p_issue in ('credentials', 'mismatch', 'late_payment') and late_payment_handled_at is null
    and (recovery_issue is null or (p_issue = 'late_payment' and recovery_issue <> p_issue));
$$;

-- Unchanged except that the customer's details go once somebody has handled it.
create or replace function public.finance_handle_late_payment(p_site_key text, p_id uuid, p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  attempt public.finance_checkout_attempts%rowtype;
begin
  if coalesce(length(btrim(p_actor)), 0) not between 1 and 320 then
    raise sqlstate 'PT400' using message = 'Handling a late payment needs the person who did it.';
  end if;
  select * into attempt from public.finance_checkout_attempts where id = p_id and site_key = p_site_key for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Finance attempt not found.';
  end if;
  if attempt.late_payment_at is null then
    raise sqlstate 'PT409' using message = 'This checkout has no late payment.';
  end if;
  if attempt.late_payment_handled_at is null then
    update public.finance_checkout_attempts set
      late_payment_handled_by = btrim(p_actor), late_payment_handled_at = now(), recovery_issue = null, unpaid_order = null, updated_at = now()
    where id = p_id returning * into attempt;
  end if;
  return to_jsonb(attempt);
end;
$$;

revoke all on function public.finance_keep_unpaid_order() from public, anon, authenticated;
revoke all on function public.finance_claim_recovery(text) from public, anon, authenticated;
grant execute on function public.finance_claim_recovery(text) to service_role;
revoke all on function public.finance_flag_payment(text, uuid, text, text, bigint, text) from public, anon, authenticated;
grant execute on function public.finance_flag_payment(text, uuid, text, text, bigint, text) to service_role;
revoke all on function public.finance_handle_late_payment(text, uuid, text) from public, anon, authenticated;
grant execute on function public.finance_handle_late_payment(text, uuid, text) to service_role;

commit;
