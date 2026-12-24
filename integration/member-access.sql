-- Run after the normal agency fixture and all shared migrations.
begin;
insert into source_private.people(id,email,name,session_version) values ('client','client@members.test','Client','client-nonce');
insert into source_private.members(workspace,person,role,restricted) values ('one','client','admin',false);
do $$
declare
  invited_customer uuid; invited_identity uuid; invited_nonce text; invited_row jsonb;
  shop text; identity_id uuid; customer uuid; nonce text; cfg jsonb; input jsonb; roster jsonb; attempt jsonb;
begin
  perform public.source_shop_install('one','main','owner',null);
  shop:=source_private.shop_schema('one','main',null,null);
  execute format('select %I.register_shop_customer(''A'',''a@members.test'',''sample'',false)',shop) into customer;
  execute format('select id,session_version from %I.shop_identities where customer_id=$1',shop)
    into identity_id,nonce using customer;
  input:=jsonb_build_object('customer',customer,'nonce',nonce);
  if public.source_members('one','main',null,null,'access',input)
      is distinct from ('{"roles":[],"permissions":[],"suspended":false}'::jsonb || jsonb_build_object('identityId',identity_id)) then
    raise exception 'Unconfigured site grants'; end if;
  cfg:= jsonb_build_object('version',0,'policy',jsonb_build_object(
    'roles','[{"id":"beginner","label":"Beginner","assignable":true,"includes":[],"permissions":["read"]},
      {"id":"advanced","label":"Advanced","assignable":true,"includes":["beginner"],"permissions":["download"]},
      {"id":"paid","label":"Paid","assignable":false,"includes":[],"permissions":["bonus"]}]'::jsonb,
    'permissions','["read","download","bonus"]'::jsonb,'signup','["beginner"]'::jsonb,
    'products','{}'::jsonb,'plans','{}'::jsonb,
    'resources',jsonb_build_array(
      jsonb_build_object('key','private','content','secret-example','permission','download','ownerId',identity_id),
      jsonb_build_object('key','other','content','secret-two','permission','read','ownerId',gen_random_uuid()))));
  begin
    perform public.source_members('one','main','client','client-nonce','configure',cfg);
    raise exception 'Client configured access';
  exception when sqlstate 'PT403' then null; end;
  begin
    perform public.source_members('one','main','editor','ok','list','{}');
    raise exception 'Editor listed members';
  exception when sqlstate 'PT403' then null; end;
  perform public.source_members('one','main','owner',null,'configure',cfg);
  roster:=public.source_members('one','main','client','client-nonce','list','{}');
  if roster#>'{members,0,effectiveRoles}' is distinct from '["beginner"]'::jsonb or
     jsonb_array_length(roster->'roles')<>2 or roster::text like '%secret-%' or roster::text like '%sample%' then
    raise exception 'Incorrect client roster'; end if;
  begin
    perform public.source_members('one','main',null,null,'resource',input||'{"key":"other"}');
    raise exception 'Cross-account resource';
  exception when sqlstate 'PT403' then null; end;
  attempt:=jsonb_build_object('version',0,'policyVersion',1,'suspended',false,'id',identity_id,'roles','["advanced"]'::jsonb);
  begin
    perform public.source_members('one','main','client','client-nonce','assign',attempt||'{"roles":["paid"]}');
    raise exception 'Locked role assigned';
  exception when sqlstate 'PT400' then null; end;
  perform public.source_members('one','main','client','client-nonce','assign',attempt);
  begin
    perform public.source_members('one','main','client','client-nonce','assign',attempt);
    raise exception 'Stale member changed';
  exception when sqlstate 'PT409' then null; end;
  if public.source_members('one','main',null,null,'resource',input||'{"key":"private"}')
     is distinct from '{"key":"private","content":"secret-example"}'::jsonb then raise exception 'Resource unavailable'; end if;
  if public.source_members('one','main',null,null,'access',input)->'roles'
     is distinct from '["advanced","beginner"]'::jsonb then raise exception 'Inheritance failed'; end if;
  perform public.source_members('one','main','client','client-nonce','assign',attempt||'{"suspended":true,"version":1}');
  begin
    perform public.source_members('one','main',null,null,'resource',input||'{"key":"private"}');
    raise exception 'Suspension did not revoke';
  exception when sqlstate 'PT403' then null; end;
  if public.source_members('one','main',null,null,'access',input)
      is distinct from '{"roles":[],"permissions":[],"suspended":true}'::jsonb then raise exception 'Suspended'; end if;
  perform public.source_members('one','main','client','client-nonce','assign',attempt||'{"version":2}');
  begin
    perform public.source_members('one','main',null,null,'access',input||'{"nonce":"bad"}');
    raise exception 'Expired session';
  exception when sqlstate 'PT401' then null; end;
  begin
    perform public.source_members('one','main','client','invalid','list','{}');
    raise exception 'Stale admin session';
  exception when sqlstate 'PT403' then null; end;
  -- An invitation can be prepared in advance. Account activation starts
  -- effective access. Reusing the customer or email cannot restore old grants.
  execute format('insert into %I.customers(name,email) values (''Invited'',''invite@members.test'') returning id',shop)
    into invited_customer;
  execute format('insert into %I.shop_identities(customer_id,email,source) values ($1,''invite@members.test'',''invited'')
    returning id,session_version',shop) into invited_identity,invited_nonce using invited_customer;
  perform public.source_members('one','main','client','client-nonce','assign',attempt || jsonb_build_object('id',invited_identity));
  select m into invited_row from jsonb_array_elements(public.source_members('one','main','client','client-nonce','list','{}')->'members') m
    where m->>'id'=invited_identity::text;
  if (invited_row @> '{"status":"invited","roles":["advanced"]}') is not true or invited_row->'effectiveRoles'<>'[]' then
    raise exception 'Invitation activated early'; end if;
  begin
    perform source_private.member_access('one','main',invited_customer,invited_nonce);
    raise exception 'Invited account active';
  exception when sqlstate 'PT401' then null; end;
  execute format('update %I.shop_identities set password_hash=''activated'' where id=$1 returning session_version',shop)
    into invited_nonce using invited_identity;
  if source_private.member_access('one','main',invited_customer,invited_nonce)->'roles'
      is distinct from '["advanced","beginner"]'::jsonb then raise exception 'Missing activated grant'; end if;
  execute format('update %I.shop_identities set disabled_at=now() where id=$1 returning session_version',shop)
    into invited_nonce using invited_identity;
  begin
    perform source_private.member_access('one','main',invited_customer,invited_nonce);
    raise exception 'Disabled account active';
  exception when sqlstate 'PT401' then null; end;
  execute format('delete from %I.shop_identities where id=$1',shop) using invited_identity;
  execute format('insert into %I.shop_identities(customer_id,email,password_hash) values ($1,''invite@members.test'',''new'')
    returning session_version',shop) into invited_nonce using invited_customer;
  if source_private.member_access('one','main',invited_customer,invited_nonce)->'roles'
      is distinct from '["beginner"]'::jsonb then raise exception 'Grant reused on new identity'; end if;

  if public.source_cms('one','main',null,null,'read','{"collections":[]}')::text like '%secret-%' then
    raise exception 'Public snapshot leaked'; end if;
  perform public.source_members('one','main','owner',null,'configure',(cfg#-'{policy,roles,1}')||'{"version":1}');
  begin
    perform public.source_members('one','main','client','client-nonce','assign',attempt||'{"version":4}');
    raise exception 'Stale policy assignment';
  exception when sqlstate 'PT409' then null; end;
  begin
    perform public.source_members('one','main','owner',null,'configure',cfg||'{"version":2}');
    raise exception 'Reused retired role';
  exception when sqlstate 'PT409' then null; end;
  if public.source_members('one','main',null,null,'access',input)->'roles' is distinct from '["beginner"]'::jsonb then
    raise exception 'Stale role retained'; end if;
  execute format('delete from %I.shop_identities where id=$1',shop) using identity_id;
  begin
    perform public.source_members('one','main',null,null,'access',input);
    raise exception 'Deleted account';
  exception when sqlstate 'PT401' then null; end;
  if has_function_privilege('authenticated','public.source_members(text,text,text,text,text,jsonb)','execute') or
     has_table_privilege('service_role','source_private.member_policies','select') then raise exception 'Unexpected privilege'; end if;
end $$;
rollback;
\echo Passed protected content, member assignment, ownership, suspension, retirement and administrator checks
