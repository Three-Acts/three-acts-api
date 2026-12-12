-- Isolated demo stores can span many server processes. The API checks mock
-- eligibility and prices first. This transaction checks mutable facts again.
begin;

create table if not exists public.simulated_checkouts (
  site_key text not null,
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  order_id uuid unique not null,
  receipt jsonb not null,
  state text not null check (state in ('held', 'settled', 'released')),
  products jsonb not null,
  discount_id uuid,
  low_stock integer not null check (low_stock >= 0),
  primary key (site_key, key_hash)
);
alter table public.simulated_checkouts enable row level security;
revoke all on public.simulated_checkouts from public, anon, authenticated, service_role;
grant select on public.simulated_checkouts to service_role;

-- Keep working and published counts distinct. Lock in a stable order, as
-- hosted reservations do, so two carts can list items in opposite orders.
create or replace function public.simulated_stock(lines jsonb, low_stock integer, releasing boolean)
returns void language plpgsql set search_path = '' as $$
declare
  item jsonb;
  product public.products%rowtype;
  live jsonb;
  units numeric;
  working_count numeric;
  live_count numeric;
  working_status text;
  live_status text;
begin
  for item in select value from jsonb_array_elements(lines) order by value->>'id' loop
    units := (item->>'quantity')::numeric;
    if units is null or units <> trunc(units) or units not between 1 and 99 then
      raise sqlstate 'PT409' using message = 'Invalid reservation quantity.';
    end if;
    select * into product from public.products where id = (item->>'id')::uuid for update;
    if not found and releasing then continue; end if;
    live := product.published_data;
    live_status := live->>'availability';
    if not releasing then
      if live is null or live->>'slug' is distinct from item->>'slug'
        or live->>'currency' is distinct from item->>'currency'
        or (live->>'price')::numeric is distinct from (item->>'price')::numeric
        or (item ? 'sku' and live->>'sku' is distinct from item->>'sku')
        or (live_status = 'preorder') is distinct from (item->>'preorder')::boolean
      then
        raise sqlstate 'PT409' using message = 'The published catalogue changed.';
      end if;
    end if;
    if (item->>'preorder')::boolean then continue; end if;
    if not releasing then units := -units; end if;
    working_count := product.inventory + units;
    live_count := (live->>'inventory')::numeric + units;
    if not releasing and (coalesce(live_status, '') not in ('in_stock', 'low_stock')
      or working_count is null or live_count is null or working_count < 0 or live_count < 0
      or working_count <> trunc(working_count) or live_count <> trunc(live_count)) then
      raise sqlstate 'PT409' using message = 'Review available units before placing this order.';
    end if;
    working_status := product.availability;
    if working_status in ('in_stock', 'low_stock') or
       (releasing and working_status = 'out_of_stock' and product.inventory = 0) then
      working_status := case when working_count = 0 then 'out_of_stock'
        when working_count <= low_stock then 'low_stock' else 'in_stock' end;
    end if;
    if live_status in ('in_stock', 'low_stock') or
       (releasing and live_status = 'out_of_stock' and live_count = units) then
      live_status := case when live_count = 0 then 'out_of_stock'
        when live_count <= low_stock then 'low_stock' else 'in_stock' end;
    end if;
    update public.products set inventory = coalesce(working_count, units), availability = working_status,
      published_data = live || jsonb_build_object('inventory', coalesce(live_count, units), 'availability', live_status)
      where id = product.id;
  end loop;
end;
$$;
revoke all on function public.simulated_stock(jsonb, integer, boolean) from public, anon, authenticated, service_role;

create or replace function public.commit_simulated_checkout(
  p_site_key text, p_key_hash text, p_request_hash text, p_order jsonb, p_receipt jsonb,
  p_products jsonb, p_discount jsonb, p_marketing_opt_in boolean, p_low_stock integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  prior public.simulated_checkouts%rowtype;
  purchase public.orders%rowtype;
  held boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended('simulated:' || p_site_key || ':' || p_key_hash, 0));
  select * into prior from public.simulated_checkouts where site_key = p_site_key and key_hash = p_key_hash;
  if found then
    if prior.request_hash is distinct from p_request_hash then
      raise sqlstate 'PT422' using message = 'The checkout key belongs to a different request.';
    end if;
    return prior.receipt;
  end if;
  purchase := jsonb_populate_record(null::public.orders, p_order);
  held := purchase.payment_method = 'eft';
  if purchase.id is null or purchase.order_number is null or purchase.shop_ownership_required is distinct from true
    or purchase.order_number is distinct from p_receipt->>'orderNumber'
    or purchase.status is distinct from (case when held then 'pending' else 'paid' end)
    or purchase.payment_status is distinct from (case when held then 'awaiting' else 'paid' end)
    or jsonb_typeof(p_products) is distinct from 'array' or jsonb_array_length(p_products) not between 1 and 50
    or (select count(distinct item->>'id') from jsonb_array_elements(p_products) as item) <> jsonb_array_length(p_products)
  then
    raise sqlstate 'PT409' using message = 'Invalid simulated order.';
  end if;
  perform public.simulated_stock(p_products, p_low_stock, false);
  if p_discount is not null then
    update public.discount_codes set times_used = coalesce(times_used, 0) + 1
      where id = (p_discount->>'id')::uuid and active
        and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at >= now())
        and (coalesce(usage_limit, 0) = 0 or coalesce(times_used, 0) < usage_limit)
        and code = p_discount->>'code' and discount_type = p_discount->>'kind'
        and coalesce(amount, 0) = (p_discount->>'amount')::numeric
        and coalesce(minimum_subtotal, 0) = (p_discount->>'minimumSubtotal')::numeric;
    if not found then raise sqlstate 'PT409' using message = 'This discount is no longer available.'; end if;
  end if;
  if purchase.shop_customer_id is not null then
    update public.customers set
      total_orders = coalesce(total_orders, 0) + 1,
      lifetime_value = coalesce(lifetime_value, 0) + case when held then 0 else purchase.total end,
      first_order_at = coalesce(first_order_at, purchase.placed_at),
      last_order_at = greatest(last_order_at, purchase.placed_at),
      marketing_opt_in = coalesce(p_marketing_opt_in, marketing_opt_in),
      phone = coalesce(nullif(btrim(phone), ''), purchase.customer_phone),
      address = coalesce(nullif(btrim(address), ''), purchase.billing_address, purchase.shipping_address),
      city = coalesce(nullif(btrim(city), ''), purchase.billing_city, purchase.shipping_city),
      postal_code = coalesce(nullif(btrim(postal_code), ''), purchase.billing_postal_code, purchase.shipping_postal_code),
      country = coalesce(nullif(btrim(country), ''), purchase.billing_country, purchase.shipping_country)
    where id = purchase.shop_customer_id and lower(btrim(email)) = purchase.customer_email;
    if not found then raise sqlstate 'PT409' using message = 'The shopper account changed.'; end if;
  end if;
  insert into public.orders (
    id, order_number, customer_email, customer_name, shop_customer_id, shop_ownership_required,
    status, payment_status, payment_method, item_count, items, subtotal, discount_total,
    discount_code, tax_total, shipping_total, total, currency, placed_at, shipping_name,
    shipping_address, shipping_city, shipping_postal_code, shipping_country, customer_phone,
    billing_name, billing_address, billing_city, billing_postal_code, billing_country, tracking_number, notes
  ) values (
    purchase.id, purchase.order_number, purchase.customer_email, purchase.customer_name, purchase.shop_customer_id, true,
    purchase.status, purchase.payment_status, purchase.payment_method, purchase.item_count, purchase.items,
    purchase.subtotal, purchase.discount_total, purchase.discount_code, purchase.tax_total, purchase.shipping_total,
    purchase.total, purchase.currency, purchase.placed_at, purchase.shipping_name, purchase.shipping_address,
    purchase.shipping_city, purchase.shipping_postal_code, purchase.shipping_country, purchase.customer_phone,
    purchase.billing_name, purchase.billing_address, purchase.billing_city, purchase.billing_postal_code,
    purchase.billing_country, '', purchase.notes
  );
  insert into public.simulated_checkouts values (
    p_site_key, p_key_hash, p_request_hash, purchase.id, p_receipt,
    case when held then 'held' else 'settled' end,
    case when held then p_products else '[]'::jsonb end,
    case when held then (p_discount->>'id')::uuid end, p_low_stock
  );
  return p_receipt;
end;
$$;
revoke all on function public.commit_simulated_checkout(text,text,text,jsonb,jsonb,jsonb,jsonb,boolean,integer) from public, anon, authenticated;
grant execute on function public.commit_simulated_checkout(text,text,text,jsonb,jsonb,jsonb,jsonb,boolean,integer) to service_role;

create or replace function public.simulated_order_transition()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  attempt public.simulated_checkouts%rowtype;
  cancelling boolean;
begin
  if old.payment_attempt_id is not null then return coalesce(new, old); end if;
  select * into attempt from public.simulated_checkouts where order_id = old.id for update;
  if not found or attempt.state = 'settled' then return coalesce(new, old); end if;
  if tg_op = 'DELETE' then
    if attempt.state = 'held' then
      raise sqlstate 'PT409' using message = 'Cancel the pending order to release stock before deleting it.';
    end if;
    return old;
  end if;
  cancelling := coalesce(new.status = 'cancelled' and new.payment_status in ('awaiting', 'failed'), false);
  if attempt.state = 'released' then
    if not cancelling then
      raise sqlstate 'PT409' using message = 'This order’s stock was released. Place a new order to reserve it again.';
    end if;
    return new;
  end if;
  if new.status = 'pending' and new.payment_status = 'awaiting' then return new; end if;
  if cancelling then
    perform public.simulated_stock(attempt.products, attempt.low_stock, true);
    update public.discount_codes set times_used = greatest(0, times_used - 1) where id = attempt.discount_id;
  elsif new.payment_status is distinct from 'paid' or new.status = 'cancelled' then
    raise sqlstate 'PT409' using message = 'Cancel this pending order or mark its payment as paid.';
  end if;
  update public.simulated_checkouts set state = case when cancelling then 'released' else 'settled' end,
    products = '[]'::jsonb, discount_id = null where order_id = old.id;
  return new;
end;
$$;
revoke all on function public.simulated_order_transition() from public, anon, authenticated, service_role;
drop trigger if exists simulated_order_transition on public.orders;
create trigger simulated_order_transition before update or delete on public.orders
  for each row execute function public.simulated_order_transition();

commit;
