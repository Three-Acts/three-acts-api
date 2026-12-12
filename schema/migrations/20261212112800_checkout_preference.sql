-- Consent takes effect in the accepted reservation. A retry returns the
-- original attempt without inserting again. Payment events only update it.
begin;

create or replace function public.finance_apply_checkout_preference()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  profile jsonb := new.checkout_payload->'customer';
  checkout_order jsonb := new.checkout_payload->'order';
  owner_id uuid := (checkout_order->>'shop_customer_id')::uuid;
begin
  -- The API derives the principal and order owner from the active session.
  -- Reject inconsistent plans instead of looking up a member by email.
  if owner_id is null
    or new.principal not like 'shop:%:' || owner_id::text
    or profile->'updateProfile' is distinct from 'true'::jsonb
    or jsonb_typeof(profile->'marketingOptIn') is distinct from 'boolean'
  then
    raise sqlstate 'PT409' using message = 'The shopper account changed. Sign in again.';
  end if;

  update public.customers set marketing_opt_in = (profile->>'marketingOptIn')::boolean
    where id = owner_id and lower(btrim(email)) = lower(btrim(checkout_order->>'customer_email'));
  if not found then
    raise sqlstate 'PT409' using message = 'The shopper account changed. Sign in again.';
  end if;
  return new;
end;
$$;

revoke all on function public.finance_apply_checkout_preference() from public, anon, authenticated;
drop trigger if exists finance_checkout_preference on public.finance_checkout_attempts;
create trigger finance_checkout_preference
after insert on public.finance_checkout_attempts
for each row when (new.checkout_payload->'customer'->'marketingOptInChanged' = 'true'::jsonb)
execute function public.finance_apply_checkout_preference();

commit;
