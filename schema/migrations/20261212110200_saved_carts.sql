-- Optional saved carts. Apply to the site's database before setting SHOP_SAVED_CART=true.
create table if not exists public.shop_saved_carts (
  site text not null,
  customer_id uuid not null references public.shop_identities(customer_id) on delete cascade,
  revision bigint not null check (revision > 0),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  receipts jsonb not null default '[]'::jsonb check (jsonb_typeof(receipts) = 'array'),
  primary key (site, customer_id)
);

alter table public.shop_saved_carts enable row level security;
revoke all on public.shop_saved_carts from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.shop_saved_carts from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on public.shop_saved_carts from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.shop_saved_carts to service_role;
  end if;
end $$;
