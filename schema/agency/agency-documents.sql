-- Agency store: people, roles, workspaces, invitations and settings.
-- Run once in the agency's own Supabase project (not a client site's
-- database), then set AGENCY_SUPABASE_URL and AGENCY_SUPABASE_SERVICE_ROLE_KEY.
--
-- One row holds the whole agency document. Every write is a compare-and-swap
-- on `version` (update ... where version = <read version>), so concurrent
-- changes can't overwrite each other.

create table if not exists public.agency_documents (
  id text primary key,
  version bigint not null check (version > 0),
  document jsonb not null,
  updated_at timestamptz not null default now()
);

-- Only the API's service role reads or writes this table.
alter table public.agency_documents enable row level security;
revoke all on table public.agency_documents from anon, authenticated;
