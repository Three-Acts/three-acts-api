-- Per-site account history stays on the protected identity. Erasing the
-- identity erases the events. Editors only need the time and access state.
begin;

alter table public.shop_identities
  add column if not exists access_history jsonb not null default '[]'::jsonb;

-- The existing disabled timestamp is the only reliable historical event.
update public.shop_identities
set access_history = jsonb_build_array(jsonb_build_object('disabled', true, 'changedAt', disabled_at))
where disabled_at is not null and access_history = '[]'::jsonb;

create or replace function public.record_account_access() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.disabled_at is null) <> (old.disabled_at is null) then
    new.access_history := (jsonb_build_array(jsonb_build_object(
      'disabled', new.disabled_at is not null,
      'changedAt', coalesce(new.disabled_at, clock_timestamp())
    )) || old.access_history) - 50;
  end if;
  return new;
end;
$$;
revoke execute on function public.record_account_access() from public, anon, authenticated;
drop trigger if exists record_account_access on public.shop_identities;
create trigger record_account_access before update of disabled_at on public.shop_identities
  for each row execute function public.record_account_access();

commit;
