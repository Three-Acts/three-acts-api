-- Return only the settings sections available on this site. Keep the
-- underlying policy, event payloads and live values out of discovery.
begin;
create or replace function public.source_site_services(ws text, website text, actor_id text, session_nonce text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
  if not exists (
    select from source_private.people p
      left join source_private.members m on m.workspace=ws and m.person=p.id
    where p.id=actor_id and p.session_version is not distinct from session_nonce
      and (p.agency_role in ('owner','admin') or m.role='admin')
  ) then raise sqlstate 'PT403' using message='Administrator required'; end if;
  return jsonb_build_object(
    'members',exists(select from source_private.member_policies where workspace=ws and site=website),
    'activity',exists(select from source_private.automation_events where workspace=ws and site=website),
    'live',exists(select from source_private.live_values where workspace=ws and site=website)
  );
end $$;
revoke all on function public.source_site_services(text,text,text,text) from public,anon,authenticated;
grant execute on function public.source_site_services(text,text,text,text) to service_role;
notify pgrst,'reload schema';
commit;
