-- Apply to each site's own commerce database. Only the API can read or
-- transition Finance attempts. The provider request follows the reservation
-- commit; callbacks can settle an attempt even if the first response was lost.
begin;

create table if not exists public.finance_checkout_attempts (
  id uuid primary key,
  site_key text not null,
  provider text not null,
  key_hash text not null,
  request_hash text not null,
  principal text not null,
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null check (currency ~ '^[a-z]{3}$'),
  status text not null default 'reserved' check (status in ('reserved', 'pending', 'paid', 'failed', 'expired')),
  provider_reference text,
  redirect_url text,
  order_number text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  checkout_payload jsonb not null,
  products jsonb not null,
  discount_id uuid,
  unique (site_key, key_hash),
  unique (provider, provider_reference),
  unique (order_number)
);

alter table public.finance_checkout_attempts enable row level security;
create index if not exists finance_checkout_open_attempts_idx
  on public.finance_checkout_attempts (site_key, created_at)
  where status in ('reserved', 'pending');
create index if not exists finance_checkout_open_principal_idx
  on public.finance_checkout_attempts (site_key, principal, lower(btrim(checkout_payload->'order'->>'customer_email')))
  where status in ('reserved', 'pending');

alter table public.orders
  add column if not exists payment_attempt_id uuid unique references public.finance_checkout_attempts(id);

create or replace function public.finance_reserve_checkout(
  p_id uuid, p_site_key text, p_provider text, p_key_hash text, p_request_hash text,
  p_principal text, p_amount_minor bigint, p_currency text, p_order_number text,
  p_checkout_payload jsonb, p_products jsonb, p_discount_id uuid
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  attempt public.finance_checkout_attempts%rowtype;
  pending_order public.orders%rowtype;
  product public.products%rowtype;
  discount public.discount_codes%rowtype;
  line jsonb;
  expected_discount jsonb;
  line_quantity numeric;
  live_inventory numeric;
  available_inventory numeric;
  next_live_availability text;
  next_draft_availability text;
  low_stock numeric;
  line_amount_minor numeric;
  normalized_email text;
  checkout_limit_key text;
  open_attempts integer;
begin
  if p_id is null
    or p_site_key is null or length(p_site_key) > 97 or p_site_key !~ '^[a-z0-9-]+/[a-z0-9-]+$'
    or p_provider is null or p_provider !~ '^[a-z][a-z0-9_-]{0,31}$'
    or p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$'
    or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$'
    or p_principal is null or length(p_principal) not between 1 and 160
    or p_amount_minor is null or p_amount_minor < 1 or p_amount_minor > 99999999
    or p_currency is null or p_currency !~ '^[a-z]{3}$'
    or p_order_number is null or length(p_order_number) not between 1 and 96
  then
    raise sqlstate 'PT400' using message = 'The checkout request is invalid.';
  end if;

  -- One submitter for this site and key. A matching replay returns the
  -- original price/plan and never reserves additional stock or discounts.
  perform pg_advisory_xact_lock(hashtextextended('finance:' || p_site_key || ':' || p_key_hash, 0));
  select * into attempt from public.finance_checkout_attempts
    where site_key = p_site_key and key_hash = p_key_hash;
  if found then
    if attempt.principal <> p_principal or attempt.request_hash <> p_request_hash or attempt.provider <> p_provider then
      raise sqlstate 'PT409' using message = 'This checkout key cannot be reused for another request.';
    end if;
    return to_jsonb(attempt);
  end if;

  if jsonb_typeof(p_checkout_payload->'order') is distinct from 'object'
    or jsonb_typeof(p_checkout_payload->'customer'->'updateProfile') is distinct from 'boolean'
    or jsonb_typeof(p_checkout_payload->'customer'->'marketingOptIn') is distinct from 'boolean'
    or jsonb_typeof(p_products) is distinct from 'array'
  then
    raise sqlstate 'PT400' using message = 'The checkout plan is invalid.';
  end if;
  if jsonb_array_length(p_products) not between 1 and 50
    or (select count(distinct item->>'id') from jsonb_array_elements(p_products) as item) <> jsonb_array_length(p_products)
  then
    raise sqlstate 'PT400' using message = 'The checkout items are invalid.';
  end if;

  pending_order := jsonb_populate_record(null::public.orders, p_checkout_payload->'order');
  if pending_order.order_number is distinct from p_order_number
    or lower(pending_order.currency) is distinct from p_currency
    or pending_order.total * 100 is distinct from p_amount_minor::numeric
    or coalesce(pending_order.customer_email, '') = ''
  then
    raise sqlstate 'PT400' using message = 'The checkout order and payment amounts do not match.';
  end if;
  if pending_order.shop_customer_id is not null and not exists (
    select 1 from public.customers where id = pending_order.shop_customer_id
      and lower(btrim(email)) = lower(btrim(pending_order.customer_email))
  ) then
    raise sqlstate 'PT409' using message = 'The shopper account changed. Sign in again.';
  end if;

  -- Several tabs may open different idempotency keys concurrently. Bound
  -- active reservations per site and shopper. Guests are limited by the
  -- email they supply. Check the limit before reserving stock.
  normalized_email := lower(btrim(pending_order.customer_email));
  checkout_limit_key := case
    when p_principal = 'guest' then 'guest:' || normalized_email
    else 'shop:' || p_principal
  end;
  perform pg_advisory_xact_lock(hashtextextended('finance-principal:' || p_site_key || ':' || checkout_limit_key, 0));
  select count(*) into open_attempts from public.finance_checkout_attempts
    where site_key = p_site_key and status in ('reserved', 'pending') and principal = p_principal
      and (p_principal <> 'guest' or lower(btrim(checkout_payload->'order'->>'customer_email')) = normalized_email);
  if open_attempts >= 3 then
    raise sqlstate 'PT429' using message = 'Resume an existing checkout before creating another.';
  end if;

  low_stock := coalesce((p_checkout_payload->>'lowStockThreshold')::numeric, 5);
  if low_stock < 0 or low_stock > 1000000 or low_stock <> trunc(low_stock) then
    raise sqlstate 'PT400' using message = 'The inventory threshold is invalid.';
  end if;

  -- Same row order across checkouts prevents carts with reversed product
  -- orders from deadlocking. Check the currently published prices under lock.
  for line in select item from jsonb_array_elements(p_products) as item order by item->>'id' loop
    if jsonb_typeof(line->'quantity') is distinct from 'number'
      or jsonb_typeof(line->'unitAmountMinor') is distinct from 'number'
      or jsonb_typeof(line->'preorder') is distinct from 'boolean'
      or nullif(line->>'slug', '') is null
      or line->>'currency' is distinct from p_currency
    then
      raise sqlstate 'PT400' using message = 'The checkout item is invalid.';
    end if;
    line_quantity := (line->>'quantity')::numeric;
    line_amount_minor := (line->>'unitAmountMinor')::numeric;
    if line_quantity not between 1 and 99 or line_quantity <> trunc(line_quantity)
      or line_amount_minor not between 0 and 99999999 or line_amount_minor <> trunc(line_amount_minor)
    then
      raise sqlstate 'PT400' using message = 'The checkout item amount or quantity is invalid.';
    end if;

    select * into product from public.products where id = (line->>'id')::uuid for update;
    if not found or product.published_data is null
      or product.published_data->>'slug' is distinct from line->>'slug'
      or lower(product.published_data->>'currency') is distinct from p_currency
      or (product.published_data->>'price')::numeric * 100 is distinct from line_amount_minor
    then
      raise sqlstate 'PT409' using message = 'The published catalogue changed. Review the cart and try again.';
    end if;

    if (line->>'preorder')::boolean then
      if product.published_data->>'availability' is distinct from 'preorder' then
        raise sqlstate 'PT409' using message = 'An item is no longer available for preorder.';
      end if;
      continue;
    end if;

    live_inventory := (product.published_data->>'inventory')::numeric;
    if coalesce(product.published_data->>'availability', '') not in ('in_stock', 'low_stock')
      or live_inventory is null or live_inventory <> trunc(live_inventory) or live_inventory < line_quantity
      or product.inventory is null or product.inventory <> trunc(product.inventory) or product.inventory < line_quantity
    then
      raise sqlstate 'PT409' using message = 'An item no longer has enough stock for this order.';
    end if;

    live_inventory := live_inventory - line_quantity;
    available_inventory := product.inventory - line_quantity;
    next_live_availability := case
      when live_inventory = 0 then 'out_of_stock'
      when live_inventory <= low_stock then 'low_stock'
      else 'in_stock'
    end;
    next_draft_availability := case
      when product.availability not in ('in_stock', 'low_stock') or product.availability is null then product.availability
      when available_inventory = 0 then 'out_of_stock'
      when available_inventory <= low_stock then 'low_stock'
      else 'in_stock'
    end;

    update public.products set
      inventory = available_inventory,
      availability = next_draft_availability,
      published_data = published_data || jsonb_build_object('inventory', live_inventory, 'availability', next_live_availability)
      where id = product.id;
  end loop;

  if p_discount_id is not null then
    expected_discount := p_checkout_payload->'discount';
    select * into discount from public.discount_codes where id = p_discount_id for update;
    if not found or discount.active is distinct from true
      or coalesce(discount.starts_at > now(), false) or coalesce(discount.ends_at < now(), false)
      or (coalesce(discount.usage_limit, 0) > 0 and coalesce(discount.times_used, 0) >= discount.usage_limit)
      or jsonb_typeof(expected_discount) is distinct from 'object'
      or discount.code is distinct from expected_discount->>'code'
      or discount.discount_type is distinct from expected_discount->>'kind'
      or coalesce(discount.amount, 0) is distinct from (expected_discount->>'amount')::numeric
      or coalesce(discount.minimum_subtotal, 0) is distinct from (expected_discount->>'minimumSubtotal')::numeric
    then
      raise sqlstate 'PT409' using message = 'The discount changed or is no longer available.';
    end if;
    update public.discount_codes set times_used = coalesce(times_used, 0) + 1 where id = discount.id;
  end if;

  insert into public.finance_checkout_attempts (
    id, site_key, provider, key_hash, request_hash, principal, amount_minor, currency,
    order_number, checkout_payload, products, discount_id
  ) values (
    p_id, p_site_key, p_provider, p_key_hash, p_request_hash, p_principal, p_amount_minor, p_currency,
    p_order_number, p_checkout_payload, p_products, p_discount_id
  ) returning * into attempt;
  return to_jsonb(attempt);
end;
$$;

create or replace function public.finance_record_session(
  p_site_key text, p_id uuid, p_provider text, p_reference text, p_amount_minor bigint,
  p_currency text, p_redirect_url text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  attempt public.finance_checkout_attempts%rowtype;
begin
  select * into attempt from public.finance_checkout_attempts where id = p_id and site_key = p_site_key for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Finance attempt not found.';
  end if;
  if attempt.provider is distinct from p_provider or attempt.currency is distinct from p_currency
    or attempt.amount_minor is distinct from p_amount_minor or p_reference is null or length(p_reference) not between 1 and 255
    or (attempt.provider_reference is not null and attempt.provider_reference <> p_reference)
  then
    raise sqlstate 'PT409' using message = 'The payment session does not match the checkout attempt.';
  end if;

  if attempt.status in ('reserved', 'pending') then
    update public.finance_checkout_attempts set
      provider_reference = p_reference,
      redirect_url = coalesce(p_redirect_url, redirect_url),
      status = 'pending',
      updated_at = now()
    where id = p_id returning * into attempt;
  end if;
  return to_jsonb(attempt);
end;
$$;

create or replace function public.finance_settle_checkout(
  p_site_key text, p_id uuid, p_provider text, p_reference text, p_amount_minor bigint,
  p_currency text, p_status text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  attempt public.finance_checkout_attempts%rowtype;
  pending_order public.orders%rowtype;
  product public.products%rowtype;
  line jsonb;
  quantity numeric;
  live_inventory numeric;
  draft_inventory numeric;
  live_availability text;
  draft_availability text;
  low_stock numeric;
  normalized_email text;
  customer_id uuid;
  paid_at timestamptz := now();
begin
  if p_status is null or p_status not in ('paid', 'failed', 'expired') then
    raise sqlstate 'PT400' using message = 'Invalid terminal payment state.';
  end if;
  select * into attempt from public.finance_checkout_attempts where id = p_id and site_key = p_site_key for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Finance attempt not found.';
  end if;
  if attempt.provider is distinct from p_provider or attempt.currency is distinct from p_currency
    or attempt.amount_minor is distinct from p_amount_minor
  then
    raise sqlstate 'PT409' using message = 'The verified payment does not match the checkout attempt.';
  end if;
  if p_reference is null then
    -- Only the API's authenticated absence check can request expiry without
    -- a reference. A recorded session or active creation window wins the race.
    if p_status <> 'expired'
      or attempt.status not in ('reserved', 'expired')
      or attempt.provider_reference is not null
      or attempt.created_at > now() - interval '60 minutes'
    then
      raise sqlstate 'PT409' using message = 'This checkout cannot be expired without a provider reference.';
    end if;
  elsif length(p_reference) not between 1 and 255
    or (attempt.provider_reference is not null and attempt.provider_reference <> p_reference)
  then
    raise sqlstate 'PT409' using message = 'The verified payment does not match the checkout attempt.';
  end if;
  if attempt.status = p_status then
    return to_jsonb(attempt);
  end if;
  if attempt.status in ('paid', 'failed', 'expired') then
    raise sqlstate 'PT409' using message = 'This payment already reached a different terminal state.';
  end if;

  -- This also associates the provider reference when a verified callback
  -- arrived before the response that created the payment session.
  if p_status = 'paid' then
    pending_order := jsonb_populate_record(null::public.orders, attempt.checkout_payload->'order');
    customer_id := pending_order.shop_customer_id;
    if customer_id is not null then
      perform 1 from public.customers where id = customer_id for key share;
      if not found then
        -- A closed shopper account must not block verified settlement, and
        -- its checkout must never fall through to matching an email.
        pending_order.shop_customer_id := null;
      end if;
    end if;

    update public.finance_checkout_attempts
      set status = 'paid', provider_reference = p_reference, updated_at = paid_at
      where id = p_id;

    insert into public.orders (
      payment_attempt_id, order_number, customer_email, customer_name, shop_customer_id, shop_ownership_required,
      status, payment_status, payment_method, item_count, items, subtotal, discount_total,
      discount_code, tax_total, shipping_total, total, currency, placed_at, shipping_name,
      shipping_address, shipping_city, shipping_postal_code, shipping_country, customer_phone, tracking_number, notes
    ) values (
      attempt.id, attempt.order_number, pending_order.customer_email, pending_order.customer_name, pending_order.shop_customer_id, true,
      'paid', 'paid', pending_order.payment_method, pending_order.item_count, pending_order.items, pending_order.subtotal,
      pending_order.discount_total, pending_order.discount_code, pending_order.tax_total, pending_order.shipping_total,
      pending_order.total, pending_order.currency, paid_at, pending_order.shipping_name, pending_order.shipping_address,
      pending_order.shipping_city, pending_order.shipping_postal_code, pending_order.shipping_country,
      pending_order.customer_phone, '', pending_order.notes
    );

    normalized_email := lower(btrim(pending_order.customer_email));
    if customer_id is null and (attempt.checkout_payload->'customer'->>'updateProfile')::boolean then
      -- Legacy isolated sites aggregate guest profiles by email. Shared shop
      -- realms pass updateProfile=false, so guest email never links an order
      -- or profile update to an existing authenticated account.
      perform pg_advisory_xact_lock(hashtextextended('finance-customer:' || normalized_email, 0));
      select id into customer_id from public.customers where lower(btrim(email)) = normalized_email
        order by created_at, id limit 1 for update;
      if not found then
        -- An ordinary sign-up may have created this profile after the read.
        -- The unique email index turns that race into a retryable settlement.
        insert into public.customers (
          name, email, phone, address, city, postal_code, country, marketing_opt_in
        ) values (
          pending_order.customer_name, normalized_email, pending_order.customer_phone, pending_order.shipping_address,
          pending_order.shipping_city, pending_order.shipping_postal_code, pending_order.shipping_country,
          (attempt.checkout_payload->'customer'->>'marketingOptIn')::boolean
        ) returning id into customer_id;
      end if;
    end if;

    if customer_id is not null then
      -- Settlement remains valid if an account is deleted after reservation.
      -- The trusted owner id will never be replaced by an email match.
      update public.customers set
        total_orders = coalesce(total_orders, 0) + 1,
        lifetime_value = coalesce(lifetime_value, 0) + pending_order.total,
        first_order_at = coalesce(first_order_at, paid_at),
        last_order_at = greatest(last_order_at, paid_at),
        phone = coalesce(nullif(btrim(phone), ''), pending_order.customer_phone),
        address = coalesce(nullif(btrim(address), ''), pending_order.shipping_address),
        city = coalesce(nullif(btrim(city), ''), pending_order.shipping_city),
        postal_code = coalesce(nullif(btrim(postal_code), ''), pending_order.shipping_postal_code),
        country = coalesce(nullif(btrim(country), ''), pending_order.shipping_country)
      where id = customer_id;
    end if;
  else
    low_stock := coalesce((attempt.checkout_payload->>'lowStockThreshold')::numeric, 5);
    for line in
      select item from jsonb_array_elements(attempt.products) as item
        where not (item->>'preorder')::boolean order by item->>'id'
    loop
      select * into product from public.products where id = (line->>'id')::uuid for update;
      if not found then
        continue;
      end if;
      quantity := (line->>'quantity')::numeric;
      draft_inventory := coalesce(product.inventory, 0) + quantity;
      draft_availability := product.availability;
      if draft_availability in ('low_stock', 'in_stock')
        or (draft_availability = 'out_of_stock' and product.inventory = 0)
      then
        draft_availability := case when draft_inventory <= low_stock then 'low_stock' else 'in_stock' end;
      end if;
      if product.published_data is not null then
        live_inventory := coalesce((product.published_data->>'inventory')::numeric, 0) + quantity;
        live_availability := product.published_data->>'availability';
        if live_availability in ('low_stock', 'in_stock')
          or (live_availability = 'out_of_stock' and live_inventory = quantity)
        then
          live_availability := case when live_inventory <= low_stock then 'low_stock' else 'in_stock' end;
        end if;
        product.published_data := product.published_data ||
          jsonb_build_object('inventory', live_inventory, 'availability', live_availability);
      end if;
      update public.products set
        inventory = draft_inventory, availability = draft_availability, published_data = product.published_data
        where id = product.id;
    end loop;

    if attempt.discount_id is not null then
      update public.discount_codes set times_used = greatest(coalesce(times_used, 0) - 1, 0)
        where id = attempt.discount_id;
    end if;
  end if;

  -- Terminal idempotency survives while the extra checkout copy of customer
  -- information and the now-unusable redirect URL are discarded.
  update public.finance_checkout_attempts set
    provider_reference = p_reference, status = p_status, updated_at = paid_at, redirect_url = null,
    checkout_payload = '{}'::jsonb, products = '[]'::jsonb, discount_id = null
  where id = p_id returning * into attempt;
  return to_jsonb(attempt);
end;
$$;

create or replace function public.finance_guard_paid_order() returns trigger
language plpgsql set search_path = ''
as $$
declare
  editable_fields text[] := array['status', 'notes', 'tracking_number', 'updated_at'];
begin
  if tg_op = 'INSERT' then
    if new.payment_attempt_id is not null and (new.shop_ownership_required is distinct from true or not exists (
      select 1 from public.finance_checkout_attempts
        where id = new.payment_attempt_id and status = 'paid' and order_number = new.order_number
    )) then
      raise sqlstate 'PT409' using message = 'A provider-backed order requires a settled payment.';
    end if;
    return new;
  end if;

  if old.payment_attempt_id is null then
    if tg_op = 'DELETE' then
      return old;
    end if;
    if new.payment_attempt_id is not null then
      raise sqlstate 'PT409' using message = 'A legacy order cannot be linked to a provider payment.';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    raise sqlstate 'PT409' using message = 'A provider-backed order cannot be deleted.';
  end if;

  -- Permit only the customer FK's ON DELETE SET NULL operation to unlink
  -- an identity. A direct update cannot reproduce the deleted parent.
  if new.shop_customer_id is null and old.shop_customer_id is not null and pg_trigger_depth() > 1
    and not exists (select 1 from public.customers where id = old.shop_customer_id)
  then
    editable_fields := array_append(editable_fields, 'shop_customer_id');
  end if;
  if (to_jsonb(new) - editable_fields) is distinct from (to_jsonb(old) - editable_fields) then
    raise sqlstate 'PT409' using message = 'Provider-backed order financial data and ownership are immutable.';
  end if;
  if new.status is distinct from old.status and not coalesce(
    (old.status = 'paid' and new.status in ('fulfilled', 'shipped'))
      or (old.status = 'fulfilled' and new.status = 'shipped'), false
  ) then
    raise sqlstate 'PT409' using message = 'This provider-backed order status change is not allowed.';
  end if;
  return new;
end;
$$;

drop trigger if exists finance_guard_paid_order on public.orders;
create trigger finance_guard_paid_order before insert or update or delete on public.orders
  for each row execute function public.finance_guard_paid_order();

revoke all on public.finance_checkout_attempts from public;
revoke all on function public.finance_reserve_checkout(uuid, text, text, text, text, text, bigint, text, text, jsonb, jsonb, uuid) from public;
revoke all on function public.finance_record_session(text, uuid, text, text, bigint, text, text) from public;
revoke all on function public.finance_settle_checkout(text, uuid, text, text, bigint, text, text) from public;
revoke all on function public.finance_guard_paid_order() from public;

do $$
declare
  browser_role name;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.finance_checkout_attempts from %I', browser_role);
    execute format('revoke all on function public.finance_reserve_checkout(uuid, text, text, text, text, text, bigint, text, text, jsonb, jsonb, uuid) from %I', browser_role);
    execute format('revoke all on function public.finance_record_session(text, uuid, text, text, bigint, text, text) from %I', browser_role);
    execute format('revoke all on function public.finance_settle_checkout(text, uuid, text, text, bigint, text, text) from %I', browser_role);
    execute format('revoke all on function public.finance_guard_paid_order() from %I', browser_role);
  end loop;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on public.finance_checkout_attempts from service_role;
    grant select on public.finance_checkout_attempts to service_role;
    grant execute on function public.finance_reserve_checkout(uuid, text, text, text, text, text, bigint, text, text, jsonb, jsonb, uuid) to service_role;
    grant execute on function public.finance_record_session(text, uuid, text, text, bigint, text, text) to service_role;
    grant execute on function public.finance_settle_checkout(text, uuid, text, text, bigint, text, text) to service_role;
  end if;
end;
$$;

commit;
