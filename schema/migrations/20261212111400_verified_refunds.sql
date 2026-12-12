-- Optional external refunds. The original payment remains settled.
begin;
alter table public.finance_checkout_attempts
  add column if not exists refunded_minor bigint not null default 0 check (refunded_minor between 0 and amount_minor),
  add column if not exists fulfilment_before_refund text;

alter table public.orders add column if not exists refunded_total numeric default 0;

create table if not exists public.finance_refunds (
  provider text not null,
  refund_reference text not null,
  attempt_id uuid not null references public.finance_checkout_attempts(id),
  amount_minor bigint not null check (amount_minor > 0),
  provider_status text not null check (provider_status in ('succeeded', 'failed', 'canceled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (provider, refund_reference)
);
create index if not exists finance_refunds_attempt_idx on public.finance_refunds(attempt_id);
alter table public.finance_refunds enable row level security;
revoke all on public.finance_refunds from public, anon, authenticated, service_role;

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
          and new.refunded_total = 0 and new.payment_status = 'paid' and new.status = 'paid'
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

  -- Only the refund RPC can change the attempt's projection. Require the
  -- exact resulting amount and states, with all other order facts intact.
  if new.refunded_total is distinct from old.refunded_total then
    editable_fields := array['status', 'payment_status', 'refunded_total', 'updated_at'];
    if (to_jsonb(new) - editable_fields) is distinct from (to_jsonb(old) - editable_fields)
      or not exists (
        select 1 from public.finance_checkout_attempts
        where id = old.payment_attempt_id and status = 'paid'
          and refunded_minor = new.refunded_total * 100
          and new.payment_status = case when refunded_minor = 0 then 'paid'
            when refunded_minor = amount_minor then 'refunded' else 'partially_refunded' end
          and new.status = case when refunded_minor = amount_minor then 'refunded'
            when old.status = 'refunded' then fulfilment_before_refund else old.status end
      ) then
      raise sqlstate 'PT409' using message = 'A refund requires matching provider evidence.';
    end if;
    return new;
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

create or replace function public.finance_record_refund(
  p_site_key text, p_id uuid, p_provider text, p_reference text, p_amount_minor bigint, p_currency text,
  p_refund_reference text, p_refund_minor bigint, p_refund_status text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  attempt public.finance_checkout_attempts%rowtype;
  purchase public.orders%rowtype;
  prior public.finance_refunds%rowtype;
  returned bigint;
begin
  select * into attempt from public.finance_checkout_attempts
    where site_key = p_site_key and id = p_id for update;
  if not found then
    raise sqlstate 'PT404' using message = 'Payment attempt not found.';
  end if;
  if attempt.status <> 'paid' or attempt.provider is distinct from p_provider
    or p_reference is null or attempt.provider_reference is distinct from p_reference
    or attempt.currency is distinct from p_currency or attempt.amount_minor is distinct from p_amount_minor
    or nullif(btrim(p_refund_reference), '') is null or length(p_refund_reference) > 255
    or p_refund_status is null or p_refund_status not in ('succeeded', 'failed', 'canceled')
    or p_refund_minor is null or p_refund_minor not between 1 and attempt.amount_minor
  then
    raise sqlstate 'PT409' using message = 'The refund did not match a settled payment.';
  end if;

  select * into purchase from public.orders where payment_attempt_id = p_id for update;
  if not found or purchase.total * 100 is distinct from attempt.amount_minor
    or lower(purchase.currency) is distinct from attempt.currency
    or purchase.order_number is distinct from attempt.order_number
  then
    raise sqlstate 'PT409' using message = 'The settled order could not be matched.';
  end if;

  -- Serialize different refunds on the same payment. Failure/cancellation
  -- supersedes success even if callbacks are retried or arrive out of order.
  select * into prior from public.finance_refunds
    where provider = p_provider and refund_reference = p_refund_reference;
  if found then
    if prior.attempt_id <> p_id or prior.amount_minor <> p_refund_minor then
      raise sqlstate 'PT409' using message = 'This refund already has different payment facts.';
    end if;
    if prior.provider_status = p_refund_status or prior.provider_status <> 'succeeded' then
      return to_jsonb(attempt);
    end if;
    update public.finance_refunds set provider_status = p_refund_status, updated_at = now()
      where provider = p_provider and refund_reference = p_refund_reference;
  else
    insert into public.finance_refunds (provider, refund_reference, attempt_id, amount_minor, provider_status)
      values (p_provider, p_refund_reference, p_id, p_refund_minor, p_refund_status);
  end if;

  select coalesce(sum(amount_minor), 0) into returned from public.finance_refunds
    where attempt_id = p_id and provider_status = 'succeeded';
  if returned > attempt.amount_minor then
    raise sqlstate 'PT409' using message = 'Refunds exceed the settled amount.';
  end if;
  if returned = attempt.refunded_minor then return to_jsonb(attempt); end if;

  update public.finance_checkout_attempts set refunded_minor = returned, updated_at = now(),
    fulfilment_before_refund = case when returned = attempt.amount_minor then purchase.status else fulfilment_before_refund end
    where id = p_id returning * into attempt;
  update public.orders set refunded_total = returned / 100.0,
    payment_status = case when returned = 0 then 'paid'
      when returned = attempt.amount_minor then 'refunded' else 'partially_refunded' end,
    status = case when returned = attempt.amount_minor then 'refunded'
      when purchase.status = 'refunded' then attempt.fulfilment_before_refund else purchase.status end
    where payment_attempt_id = p_id;
  return to_jsonb(attempt);
end;
$$;

revoke all on function public.finance_record_refund(text, uuid, text, text, bigint, text, text, bigint, text)
  from public, anon, authenticated;
grant execute on function public.finance_record_refund(text, uuid, text, text, bigint, text, text, bigint, text)
  to service_role;
commit;
