-- People in the CMS: editors can disable, enable and delete a site's accounts,
-- and see when each one last signed in and how it came to be.
begin;

alter table public.shop_identities
  add column if not exists disabled_at timestamptz,
  add column if not exists last_signed_in_at timestamptz,
  add column if not exists source text not null default 'signed_up';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'shop_identities_source_check') then
    alter table public.shop_identities
      add constraint shop_identities_source_check check (source in ('signed_up', 'checkout', 'imported', 'invited'));
  end if;
end;
$$;

create index if not exists shop_identities_created_at_idx on public.shop_identities (created_at desc);

-- The API (service role) may now also record sign-ins, disable accounts and delete them.
-- Passwords stay write-only through the existing password_hash grant.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant update (disabled_at, last_signed_in_at) on public.shop_identities to service_role;
    grant delete on public.shop_identities to service_role;
  end if;
end;
$$;

commit;
