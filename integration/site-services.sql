begin;
set local role service_role;
do $$
begin
  if public.source_site_services('one','main','owner',null)
    is distinct from '{"members":false,"activity":false,"live":false}'::jsonb
  then raise exception 'Unexpected services for an unconfigured site'; end if;
  begin
    perform public.source_site_services('one','main','editor','ok');
    raise exception 'Editor could discover admin services';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_site_services('one','main',null,null);
    raise exception 'Anonymous discovery allowed';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_site_services('one','main','owner','revoked');
    raise exception 'Revoked session allowed';
  exception when sqlstate 'PT403' then null; end;
end $$;
rollback;
\echo Passed admin-only site services discovery
