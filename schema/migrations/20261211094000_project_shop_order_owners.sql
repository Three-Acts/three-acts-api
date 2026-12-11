-- New orders can prove which authenticated customer checked out. Legacy
-- orders have no verified owner here; never infer one from an email address.
begin;

alter table public.orders
  add column if not exists shop_customer_id uuid
    references public.customers(id) on delete set null,
  add column if not exists shop_ownership_required boolean not null default false;

create index if not exists orders_shop_customer_idx
  on public.orders (shop_customer_id, placed_at)
  where shop_customer_id is not null;

commit;
