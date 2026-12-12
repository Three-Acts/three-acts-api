-- A compare-and-set reset consumes the link and invalidates old sessions,
-- including sessions issued through another member of a shared project shop.
alter table public.shop_identities add column if not exists session_version uuid;
alter table public.shop_identities alter column session_version set default gen_random_uuid();
create or replace function public.rotate_shopper_session() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.password_hash is distinct from old.password_hash
    or (new.disabled_at is not null and new.disabled_at is distinct from old.disabled_at) then
    new.session_version := gen_random_uuid();
  end if;
  return new;
end;
$$;
revoke execute on function public.rotate_shopper_session() from public, anon, authenticated;
drop trigger if exists rotate_shopper_session on public.shop_identities;
create trigger rotate_shopper_session before update on public.shop_identities
  for each row execute function public.rotate_shopper_session();

-- A guest purchase with explicit ownership cannot grant access by email.
-- Continue protecting legacy email-only orders and existing customer profiles.
create or replace function public.register_shop_customer(
  customer_name text,
  account_email text,
  account_password_hash text,
  customer_marketing_opt_in boolean
) returns uuid
language plpgsql security invoker set search_path = ''
as $$
declare
  new_customer_id uuid;
begin
  if exists (select 1 from public.customers where lower(btrim(email)) = account_email)
    or exists (select 1 from public.orders where lower(btrim(customer_email)) = account_email and shop_ownership_required is not true) then
    raise unique_violation using message = 'Customer email already registered';
  end if;

  insert into public.customers (name, email, marketing_opt_in)
  values (customer_name, account_email, customer_marketing_opt_in)
  returning id into new_customer_id;

  insert into public.shop_identities (email, password_hash, customer_id)
  values (account_email, account_password_hash, new_customer_id);

  return new_customer_id;
end;
$$;

create index if not exists orders_owner_lookup on public.orders(shop_customer_id, order_number);
create or replace function public.shopper_orders(owner_id uuid, legacy_email text, requested_number text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(o), '[]'::jsonb) from public.orders o
  where (o.shop_customer_id = owner_id or (
    o.shop_customer_id is null and o.payment_attempt_id is null and not o.shop_ownership_required
    and lower(btrim(o.customer_email)) = lower(btrim(legacy_email))
  )) and (requested_number is null or o.order_number = requested_number);
$$;
revoke execute on function public.shopper_orders(uuid,text,text) from public, anon, authenticated;
grant execute on function public.shopper_orders(uuid,text,text) to service_role;
