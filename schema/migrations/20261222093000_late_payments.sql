-- A payment can still arrive after its checkout ended. Keep it for an
-- administrator instead of refusing it. An administrator can also end a
-- checkout as unpaid when its website can no longer answer for it.
begin;

alter table public.finance_checkout_attempts
  add column if not exists closed_by text,
  add column if not exists closed_at timestamptz,
  -- Set while the customer's payment page may still take money for a closed attempt.
  add column if not exists payable_until timestamptz,
  add column if not exists late_payment_at timestamptz,
  add column if not exists late_payment_handled_by text,
  add column if not exists late_payment_handled_at timestamptz;

-- An attempt that ended unpaid keeps an issue only until a person has handled it.
create index if not exists finance_review_idx
  on public.finance_checkout_attempts (site_key, late_payment_at)
  where status in ('failed', 'expired') and recovery_issue is not null;

create index if not exists finance_payable_idx
  on public.finance_checkout_attempts (site_key, payable_until)
  where payable_until is not null;

-- Money was reported for an attempt that ended unpaid. `late_payment` is a
-- payment that matches it. The other issues are payments the API refused. The
-- stock and the discount are already released and may be gone, so none of them
-- becomes an order here. Once a person has handled it, repeats change nothing.
-- A reference that another attempt already has is left out.
create or replace function public.finance_flag_payment(p_site_key text, p_id uuid, p_reference text, p_issue text)
returns void language sql security definer set search_path = '' as $$
  update public.finance_checkout_attempts a set
    provider_reference = coalesce(a.provider_reference, (select p_reference where not exists (
      select from public.finance_checkout_attempts where provider = a.provider and provider_reference = p_reference))),
    late_payment_at = coalesce(late_payment_at, now()), recovery_issue = p_issue, payable_until = null, updated_at = now()
  where id = p_id and site_key = p_site_key and status in ('failed', 'expired')
    and p_issue in ('credentials', 'mismatch', 'late_payment') and late_payment_handled_at is null
    and (recovery_issue is null or (p_issue = 'late_payment' and recovery_issue <> p_issue));
$$;

-- Unchanged except for a paid result on an attempt that already ended unpaid,
-- a second unpaid result, an attempt an administrator is closing, a reference
-- that belongs to another attempt, and an open attempt's issue, which ends with it.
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
    -- Only the API's authenticated absence check, or an administrator's close,
    -- can request expiry without a reference. A recorded session wins the race.
    if p_status <> 'expired'
      or attempt.status not in ('reserved', 'expired')
      or attempt.provider_reference is not null
      or (attempt.closed_by is null and attempt.created_at > now() - interval '60 minutes')
    then
      raise sqlstate 'PT409' using message = 'This checkout cannot be expired without a provider reference.';
    end if;
  elsif length(p_reference) not between 1 and 255
    or (attempt.provider_reference is not null and attempt.provider_reference <> p_reference)
    or exists (select from public.finance_checkout_attempts
      where provider = p_provider and provider_reference = p_reference and id <> p_id)
  then
    raise sqlstate 'PT409' using message = 'The verified payment does not match the checkout attempt.';
  end if;
  if attempt.status = 'paid' then
    if p_status = 'paid' then
      return to_jsonb(attempt);
    end if;
    raise sqlstate 'PT409' using message = 'This payment already reached a different terminal state.';
  end if;
  if attempt.status in ('failed', 'expired') then
    if p_status = 'paid' then
      perform public.finance_flag_payment(p_site_key, p_id, p_reference, 'late_payment');
    else
      -- The provider's own final answer. Nobody can pay any more.
      update public.finance_checkout_attempts set payable_until = null where id = p_id and payable_until is not null;
    end if;
    select * into attempt from public.finance_checkout_attempts where id = p_id;
    return to_jsonb(attempt);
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
      payment_attempt_id, test_payment, order_number, customer_email, customer_name, shop_customer_id, shop_ownership_required,
      status, payment_status, payment_method, item_count, items, subtotal, discount_total,
      discount_code, tax_total, shipping_total, total, currency, placed_at, shipping_name,
      shipping_address, shipping_city, shipping_postal_code, shipping_country,
      billing_name, billing_address, billing_city, billing_postal_code, billing_country,
      customer_phone, tracking_number, notes
    ) values (
      attempt.id, coalesce(attempt.mode = 'demo', false), attempt.order_number, pending_order.customer_email, pending_order.customer_name, pending_order.shop_customer_id, true,
      'paid', 'paid', pending_order.payment_method, pending_order.item_count, pending_order.items, pending_order.subtotal,
      pending_order.discount_total, pending_order.discount_code, pending_order.tax_total, pending_order.shipping_total,
      pending_order.total, pending_order.currency, paid_at, pending_order.shipping_name, pending_order.shipping_address,
      pending_order.shipping_city, pending_order.shipping_postal_code, pending_order.shipping_country,
      pending_order.billing_name, pending_order.billing_address, pending_order.billing_city,
      pending_order.billing_postal_code, pending_order.billing_country,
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
          pending_order.customer_name, normalized_email, pending_order.customer_phone, coalesce(pending_order.billing_address, pending_order.shipping_address),
          coalesce(pending_order.billing_city, pending_order.shipping_city), coalesce(pending_order.billing_postal_code, pending_order.shipping_postal_code), coalesce(pending_order.billing_country, pending_order.shipping_country),
          (attempt.checkout_payload->'customer'->>'marketingOptIn')::boolean
        ) returning id into customer_id;
      end if;
    end if;

    if customer_id is not null then
      -- Settlement remains valid if an account is deleted after reservation.
      -- The trusted owner id will never be replaced by an email match.
      update public.customers set
        total_orders = coalesce(total_orders, 0) + case when attempt.mode = 'demo' then 0 else 1 end,
        lifetime_value = coalesce(lifetime_value, 0) + case when attempt.mode = 'demo' then 0 else pending_order.total end,
        first_order_at = case when attempt.mode = 'demo' then first_order_at else coalesce(first_order_at, paid_at) end,
        last_order_at = case when attempt.mode = 'demo' then last_order_at else greatest(last_order_at, paid_at) end,
        phone = coalesce(nullif(btrim(phone), ''), pending_order.customer_phone),
        address = coalesce(nullif(btrim(address), ''), coalesce(pending_order.billing_address, pending_order.shipping_address)),
        city = coalesce(nullif(btrim(city), ''), coalesce(pending_order.billing_city, pending_order.shipping_city)),
        postal_code = coalesce(nullif(btrim(postal_code), ''), coalesce(pending_order.billing_postal_code, pending_order.shipping_postal_code)),
        country = coalesce(nullif(btrim(country), ''), coalesce(pending_order.billing_country, pending_order.shipping_country))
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
    provider_reference = p_reference, status = p_status, updated_at = paid_at, redirect_url = null, recovery_issue = null,
    checkout_payload = '{}'::jsonb, products = '[]'::jsonb, discount_id = null
  where id = p_id returning * into attempt;
  return to_jsonb(attempt);
end;
$$;

-- Ends an open checkout through the same settlement, so its stock and discount
-- are released once. The reference is what the website found, if it answered.
-- One that another attempt already has must not keep this one open.
-- With an issue, the website reported money that can't be accepted for it. The
-- scheduled check keeps asking about a page that may still take money.
create or replace function public.finance_close_checkout(
  p_site_key text, p_id uuid, p_actor text, p_reference text, p_issue text, p_payable_until timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  attempt public.finance_checkout_attempts%rowtype;
begin
  if coalesce(length(btrim(p_actor)), 0) not between 1 and 320 then
    raise sqlstate 'PT400' using message = 'Closing a checkout needs the person who did it.';
  end if;
  select * into attempt from public.finance_checkout_attempts where id = p_id and site_key = p_site_key for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Finance attempt not found.';
  end if;
  if attempt.status = 'paid' then
    raise sqlstate 'PT409' using message = 'This payment already reached a different terminal state.';
  end if;
  if attempt.status in ('reserved', 'pending') then
    update public.finance_checkout_attempts set
      closed_by = btrim(p_actor), closed_at = now(), payable_until = p_payable_until, recovery_after = null,
      provider_reference = coalesce(attempt.provider_reference, (select p_reference where not exists (
        select from public.finance_checkout_attempts where provider = attempt.provider and provider_reference = p_reference)))
    where id = p_id returning * into attempt;
    perform public.finance_settle_checkout(
      p_site_key, p_id, attempt.provider, attempt.provider_reference, attempt.amount_minor, attempt.currency, 'expired'
    );
  end if;
  if p_issue is not null then
    perform public.finance_flag_payment(p_site_key, p_id, p_reference, p_issue);
  end if;
  select * into attempt from public.finance_checkout_attempts where id = p_id;
  return to_jsonb(attempt);
end;
$$;

-- The first person to handle a late payment stays on record.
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
      late_payment_handled_by = btrim(p_actor), late_payment_handled_at = now(), recovery_issue = null, updated_at = now()
    where id = p_id returning * into attempt;
  end if;
  return to_jsonb(attempt);
end;
$$;

-- Unchanged except for closed attempts whose payment page may still be open.
-- All of them take turns, so many closed ones can't hold up the rest.
create or replace function public.finance_claim_recovery(p_site_key text)
returns table(attempt_id uuid, provider_name text, lease_id uuid)
language sql security definer set search_path = '' as $$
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

revoke all on function public.finance_claim_recovery(text) from public, anon, authenticated;
grant execute on function public.finance_claim_recovery(text) to service_role;
revoke all on function public.finance_flag_payment(text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.finance_flag_payment(text, uuid, text, text) to service_role;
revoke all on function public.finance_settle_checkout(text, uuid, text, text, bigint, text, text) from public, anon, authenticated;
grant execute on function public.finance_settle_checkout(text, uuid, text, text, bigint, text, text) to service_role;
revoke all on function public.finance_close_checkout(text, uuid, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.finance_close_checkout(text, uuid, text, text, text, timestamptz) to service_role;
revoke all on function public.finance_handle_late_payment(text, uuid, text) from public, anon, authenticated;
grant execute on function public.finance_handle_late_payment(text, uuid, text) to service_role;

commit;
