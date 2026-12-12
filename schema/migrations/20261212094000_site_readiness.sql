-- Service-only, read-only verification of the installed platform schema.
create or replace function public.platform_site_ready()
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists(select 1 from public.cms_publication where id = 1)
    and has_column_privilege(current_user, 'public.shop_identities', 'session_version', 'SELECT')
    and has_column_privilege(current_user, 'public.finance_checkout_attempts', 'recovery_after', 'SELECT')
    and has_function_privilege(current_user, 'public.consume_request_limit(text,integer)', 'EXECUTE')
    and has_function_privilege(current_user, 'public.shopper_orders(uuid,text,text)', 'EXECUTE')
    and has_function_privilege(current_user, 'public.cms_publish_reviewed(jsonb)', 'EXECUTE');
$$;
revoke execute on function public.platform_site_ready() from public, anon, authenticated;
grant execute on function public.platform_site_ready() to service_role;
