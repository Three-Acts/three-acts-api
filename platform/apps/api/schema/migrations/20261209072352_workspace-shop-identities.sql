-- Workspace credentials live beside the workspace's customer table and belong to the API.
begin;

create table if not exists public.shop_identities (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email <> '' and email = lower(btrim(email))),
  password_hash text,
  customer_id uuid not null unique references public.customers(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.shop_identities enable row level security;
revoke all on public.shop_identities from public;

create index if not exists customers_shop_normalized_email_idx on public.customers (lower(btrim(email)));
create index if not exists orders_shop_normalized_email_idx on public.orders (lower(btrim(customer_email)));

-- A submitted email does not establish ownership of a guest's order history.
-- Matching old email values case-insensitively keeps this rule for existing data.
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
    or exists (select 1 from public.orders where lower(btrim(customer_email)) = account_email) then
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

revoke execute on function public.register_shop_customer(text, text, text, boolean) from public;

do $$
declare
  browser_role name;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.shop_identities from %I', browser_role);
    execute format('revoke execute on function public.register_shop_customer(text, text, text, boolean) from %I', browser_role);
  end loop;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on public.shop_identities from service_role;
    grant select, insert, update (password_hash) on public.shop_identities to service_role;
    grant execute on function public.register_shop_customer(text, text, text, boolean) to service_role;
  end if;
end;
$$;

commit;
