-- Reconciliation leases coordinate workers across serverless instances.
-- Only finance_settle_checkout can transition an attempt or release a hold.
begin;
alter table public.finance_checkout_attempts
  add column if not exists recovery_count integer not null default 0,
  add column if not exists recovery_after timestamptz,
  add column if not exists recovery_lease uuid,
  add column if not exists recovery_issue text;

create index if not exists finance_recovery_due_idx
  on public.finance_checkout_attempts (site_key, recovery_after, created_at)
  where status in ('reserved', 'pending');

create or replace function public.finance_claim_recovery(p_site_key text)
returns table(attempt_id uuid, provider_name text, lease_id uuid)
language sql security definer set search_path = '' as $$
  with due as (
    select id from public.finance_checkout_attempts
    where site_key = p_site_key and status in ('reserved', 'pending')
      and (recovery_after is null or recovery_after <= now())
      and created_at <= now() - case when provider_reference is null
        then interval '1 hour' else interval '5 minutes' end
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

-- A crashed worker leaves its item eligible after the lease. A worker that
-- completes late cannot overwrite a newer retry decision or a final webhook.
create or replace function public.finance_defer_recovery(
  p_site_key text, p_id uuid, p_lease uuid, p_issue text
) returns void language sql security definer set search_path = '' as $$
  update public.finance_checkout_attempts
  set recovery_lease = null,
      recovery_issue = case when p_issue in ('credentials', 'mismatch', 'unavailable') then p_issue end,
      recovery_after = now() + case
        when p_issue is null then interval '5 minutes'
        when p_issue in ('credentials', 'mismatch') then interval '1 hour'
        else least(interval '1 hour', interval '5 minutes' * (2 ^ least(4, recovery_count - 1))) end
  where site_key = p_site_key and id = p_id and recovery_lease = p_lease
    and status in ('reserved', 'pending');
$$;

revoke all on function public.finance_claim_recovery(text) from public, anon, authenticated;
revoke all on function public.finance_defer_recovery(text, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.finance_claim_recovery(text) to service_role;
grant execute on function public.finance_defer_recovery(text, uuid, uuid, text) to service_role;
commit;
