-- Install in each site database and in the agency database for CMS sign-in.
create table if not exists public.platform_request_limits (
  bucket text primary key, expires_at timestamptz not null, hits integer not null
);
create index if not exists request_limits_expiry on public.platform_request_limits(expires_at);
alter table public.platform_request_limits enable row level security;
revoke all on public.platform_request_limits from public, anon, authenticated;
create or replace function public.consume_request_limit(bucket_key text, maximum integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare allowed boolean;
begin
  if bucket_key !~ '^[a-f0-9]{64}$' or maximum not between 1 and 1000 then raise exception 'Invalid limit'; end if;
  delete from public.platform_request_limits where bucket in (
    select bucket from public.platform_request_limits where expires_at < now() order by expires_at limit 32 for update skip locked
  );
  insert into public.platform_request_limits as limits values (bucket_key, now() + interval '10 minutes', 1)
  on conflict (bucket) do update set
    hits = case when limits.expires_at <= now() then 1 else least(limits.hits + 1, maximum + 1) end,
    expires_at = case when limits.expires_at <= now() then excluded.expires_at else limits.expires_at end
  returning hits <= maximum into allowed;
  return allowed;
end;
$$;
revoke execute on function public.consume_request_limit(text,integer) from public, anon, authenticated;
grant execute on function public.consume_request_limit(text,integer) to service_role;

create or replace function public.platform_limits_ready()
returns boolean language sql stable security invoker set search_path = '' as $$
  select has_function_privilege(current_user, 'public.consume_request_limit(text,integer)', 'EXECUTE')
    and to_regclass('public.platform_request_limits') is not null;
$$;
revoke execute on function public.platform_limits_ready() from public, anon, authenticated;
grant execute on function public.platform_limits_ready() to service_role;
