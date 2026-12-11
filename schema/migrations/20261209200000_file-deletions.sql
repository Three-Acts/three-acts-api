-- Stored files waiting to be deleted. Deleting an asset removes it from the
-- library at once; its file stays until a publish made after the delete is
-- live, then the API deletes it and drops the row (collectDeletedFiles in
-- api/_lib/cms/service.ts). published_at is when the first publish after the
-- delete started. Written only by the API's service role, which always sets
-- requested_at (to the millisecond: rows are dropped by an exact match).
begin;

create table if not exists public.cms_file_deletions (
  url text primary key check (url <> ''),
  requested_at timestamptz not null,
  published_at timestamptz
);

create index if not exists cms_file_deletions_published_at_idx on public.cms_file_deletions (published_at, requested_at);

alter table public.cms_file_deletions enable row level security;
revoke all on public.cms_file_deletions from public;

-- Supabase's browser roles get nothing; its service role gets what the API
-- uses (these roles exist only on Supabase).
do $$
declare
  browser_role text;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.cms_file_deletions from %I', browser_role);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke all on public.cms_file_deletions from service_role;
    grant select, insert, update, delete on public.cms_file_deletions to service_role;
  end if;
end
$$;

commit;
