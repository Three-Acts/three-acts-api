-- Shops and customer accounts for shared sites. Each shop has its own private
-- schema holding the same tables, functions and triggers as a dedicated site
-- database. Apply once after 005_forms.sql, then apply 007_shop_template.sql.
--
-- No shop schema is exposed through the REST API and no API role can use one.
-- The functions below are the only way in. They find the schema from the
-- website they are given, so no caller ever names a schema.
begin;
create table source_private.shop_template (
  position integer primary key check (position > 0),
  name text unique not null,
  statements text not null
);
create table source_private.shops (
  workspace text not null, site text not null,
  schema_name text unique not null check (schema_name ~ '^shop_[a-f0-9]{32}$'),
  -- The last template step applied to this shop.
  position integer not null references source_private.shop_template,
  installed_at timestamptz not null default now(), installed_by text not null,
  primary key (workspace,site),
  foreign key (workspace,site) references source_private.sites(workspace,slug)
);
alter table source_private.shop_template enable row level security;
alter table source_private.shops enable row level security;
revoke all on source_private.shop_template, source_private.shops from public, anon, authenticated, service_role;

-- An applied step never changes. A correction is a new migration, as it is for
-- a dedicated site.
create function source_private.add_shop_step(step integer, step_name text, step_statements text) returns void
language plpgsql security definer set search_path='' as $$
begin
  if exists (select from source_private.shop_template t
      where (t.position=step or t.name=step_name) and (t.position,t.name,t.statements) is distinct from (step,step_name,step_statements)) then
    raise exception 'Shop template step % (%) differs from the one already applied', step, step_name;
  end if;
  if step>1 and not exists (select from source_private.shop_template t where t.position=step-1) then
    raise exception 'Shop template step % is missing', step-1;
  end if;
  insert into source_private.shop_template(position,name,statements) values(step,step_name,step_statements)
    on conflict (position) do nothing;
end $$;
revoke all on function source_private.add_shop_step(integer,text,text) from public,anon,authenticated,service_role;

-- Runs the steps after `done` in one shop's schema. Unqualified names in a step
-- resolve to that schema only.
create function source_private.apply_shop_steps(shop text, done integer) returns integer
language plpgsql security definer set search_path='' as $$
declare step record; latest integer := done;
begin
  if shop !~ '^shop_[a-f0-9]{32}$' then raise exception 'Invalid shop schema'; end if;
  for step in select t.position,t.statements from source_private.shop_template t where t.position>done order by t.position loop
    perform set_config('search_path',shop,true);
    execute replace(step.statements,'{{shop}}',shop);
    latest := step.position;
  end loop;
  return latest;
end $$;
revoke all on function source_private.apply_shop_steps(text,integer) from public,anon,authenticated,service_role;

create function source_private.upgrade_shops() returns void
language plpgsql security definer set search_path='' as $$
declare shop record;
begin
  for shop in select s.workspace,s.site,s.schema_name,s.position from source_private.shops s order by s.schema_name for update loop
    update source_private.shops s set position=source_private.apply_shop_steps(shop.schema_name,shop.position)
      where s.workspace=shop.workspace and s.site=shop.site;
  end loop;
end $$;
revoke all on function source_private.upgrade_shops() from public,anon,authenticated,service_role;

-- The schema for one active website, after checking the person's current access.
-- Shoppers and payment callbacks have no actor. The API authenticates those.
create function source_private.shop_schema(ws text, website text, actor_id text, session_nonce text) returns text
language plpgsql security definer set search_path='' as $$
declare shop source_private.shops%rowtype;
begin
  perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
  select * into shop from source_private.shops s where s.workspace=ws and s.site=website;
  if not found then raise sqlstate 'PT503' using message='Shop not installed'; end if;
  if shop.position is distinct from (select max(t.position) from source_private.shop_template t) then
    raise sqlstate 'PT503' using message='Shop needs an update';
  end if;
  return shop.schema_name;
end $$;
revoke all on function source_private.shop_schema(text,text,text,text) from public,anon,authenticated,service_role;

-- Creates one website's shop. Repeating it changes nothing.
create function public.source_shop_install(ws text, website text, actor_id text, session_nonce text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare shop text; latest integer; live uuid;
begin
  if actor_id is null then raise sqlstate 'PT403' using message='Administrator required'; end if;
  perform public.source_cms(ws,website,actor_id,session_nonce,'revision','{}');
  if not exists (
    select from source_private.people p left join source_private.members m on m.workspace=ws and m.person=p.id
    where p.id=actor_id and (p.agency_role in ('owner','admin') or m.role='admin')
  ) then raise sqlstate 'PT403' using message='Administrator required'; end if;
  perform pg_advisory_xact_lock(hashtextextended('source-shop/' || ws || '/' || website,0));
  if exists (select from source_private.shops s where s.workspace=ws and s.site=website) then
    perform source_private.shop_schema(ws,website,actor_id,session_nonce);
    return jsonb_build_object('installed',true,'created',false);
  end if;
  -- An upgrade adds its steps before it lists the shops. Wait for one that has
  -- started, and hold off the next until this shop is on the list.
  lock table source_private.shop_template in share mode;
  if not exists (select from source_private.shop_template) then
    raise sqlstate 'PT503' using message='Shop template missing';
  end if;
  shop := 'shop_' || replace(gen_random_uuid()::text,'-','');
  execute format('create schema %I',shop);
  execute format('revoke all on schema %I from public, anon, authenticated, service_role',shop);
  -- The same defaults Supabase gives the service role in a dedicated site's
  -- public schema. They grant nothing while the role can't use this schema.
  execute format('alter default privileges in schema %I grant all on tables to service_role',shop);
  execute format('alter default privileges in schema %I grant all on sequences to service_role',shop);
  execute format('alter default privileges in schema %I grant execute on functions to service_role',shop);
  latest := source_private.apply_shop_steps(shop,0);
  select revision into strict live from source_private.sites where workspace=ws and slug=website;
  execute format('update %I.cms_publication set revision=$1 where id=1',shop) using live;
  insert into source_private.shops(workspace,site,schema_name,position,installed_by) values(ws,website,shop,latest,actor_id);
  return jsonb_build_object('installed',true,'created',true);
end $$;
revoke all on function public.source_shop_install(text,text,text,text) from public,anon,authenticated;
grant execute on function public.source_shop_install(text,text,text,text) to service_role;

-- A dedicated site's API runs as service_role. Hold a shared shop to the same
-- table and column grants, although these functions run as their owner.
create function source_private.shop_column(rel regclass, name text, privilege text) returns text
language plpgsql stable security definer set search_path='' as $$
begin
  if name is null or not exists (select from pg_catalog.pg_attribute a
      where a.attrelid=rel and a.attname=name and a.attnum>0 and not a.attisdropped) then
    raise sqlstate '42703' using message=format('column %s does not exist',coalesce(name,'null'));
  end if;
  if not has_column_privilege('service_role',rel,name,privilege) then
    raise sqlstate '42501' using message='permission denied';
  end if;
  return format('target.%I',name);
end $$;
revoke all on function source_private.shop_column(regclass,text,text) from public,anon,authenticated,service_role;

-- One condition or an and/or group. Names are checked against the table and
-- values are always quoted literals.
create function source_private.shop_condition(rel regclass, node jsonb) returns text
language plpgsql stable security definer set search_path='' as $$
declare expression text; result text; joined text;
begin
  if node ? 'and' or node ? 'or' then
    select string_agg(source_private.shop_condition(rel,value),case when node ? 'and' then ' and ' else ' or ' end)
      into joined from jsonb_array_elements(coalesce(node->'and',node->'or'));
    if joined is null then raise sqlstate 'PT400' using message='Empty condition'; end if;
    return '(' || joined || ')';
  end if;
  expression := source_private.shop_column(rel,node->>'column','SELECT');
  if node->>'path' is not null then expression := format('(%s->>%L)',expression,node->>'path'); end if;
  case node->>'op'
    when 'eq' then result := format('%s = %L',expression,node->>'value');
    when 'lte' then result := format('%s <= %L',expression,node->>'value');
    when 'ilike' then result := format('%s ilike %L',expression,node->>'value');
    when 'null' then result := format('%s is null',expression);
    when 'in' then
      select format('%s in (%s)',expression,string_agg(format('%L',value),',')) into result
        from jsonb_array_elements_text(node->'values');
      result := coalesce(result,'false');
    else raise sqlstate 'PT400' using message='Unsupported condition';
  end case;
  if coalesce((node->>'not')::boolean,false) then result := format('not (%s)',result); end if;
  return result;
end $$;
revoke all on function source_private.shop_condition(regclass,jsonb) from public,anon,authenticated,service_role;

-- Withdrawing a live product rotates the shop's own marker, as it does on a
-- dedicated site. Carry that to the website's one revision in the same
-- transaction. Every path locks the shop's marker before the website, and both
-- always change together. A publish that finished meanwhile also changes the
-- marker, so read it again under its lock: that value is the website's too.
create function source_private.follow_shop_revision(ws text, website text, shop text, previous uuid) returns void
language plpgsql security definer set search_path='' as $$
declare latest uuid;
begin
  execute format('select revision from %I.cms_publication where id=1',shop) into strict latest;
  if latest is distinct from previous then
    execute format('select revision from %I.cms_publication where id=1 for update',shop) into strict latest;
    update source_private.sites set revision=latest where workspace=ws and slug=website;
  end if;
end $$;
revoke all on function source_private.follow_shop_revision(text,text,text,uuid) from public,anon,authenticated,service_role;

-- Reads and writes one table, or calls one function, in the website's own shop.
-- Publishing isn't available here: it has to include the website's content.
create function public.source_shop(ws text, website text, actor_id text, session_nonce text,
  operation text, input jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  shop text; rel regclass; rel_name text; previous uuid; result jsonb; total bigint;
  picked text; condition text; ordering text; names text[]; routine record; arguments text;
begin
  shop := source_private.shop_schema(ws,website,actor_id,session_nonce);
  -- Triggers without their own search path see this shop and nothing else.
  perform set_config('search_path',shop,true);
  execute format('select revision from %I.cms_publication where id=1',shop) into strict previous;

  if operation='call' then
    if input->>'name' not in ('register_shop_customer','shopper_orders','platform_site_ready',
        'finance_reserve_checkout','finance_record_session','finance_settle_checkout','finance_record_refund',
        'finance_close_checkout','finance_handle_late_payment',
        'finance_claim_recovery','finance_defer_recovery','commit_simulated_checkout') then
      raise sqlstate 'PT403' using message='Operation denied';
    end if;
    select p.oid,p.proretset,p.proargnames,p.pronargs,p.proargtypes into strict routine from pg_catalog.pg_proc p
      where p.pronamespace=shop::regnamespace and p.proname=input->>'name';
    if not has_function_privilege('service_role',routine.oid,'EXECUTE') then
      raise sqlstate '42501' using message='permission denied';
    end if;
    if exists (select from jsonb_object_keys(input->'arguments') k
        where not k = any(coalesce(routine.proargnames[1:routine.pronargs],'{}'))) then
      raise sqlstate 'PT400' using message='Unknown argument';
    end if;
    select string_agg(format('%I => (select a.%I from jsonb_to_record($1) as a(%I %s))',n.name,n.name,n.name,
        format_type(routine.proargtypes[n.i-1],null)),', ' order by n.i) into arguments
      from unnest(routine.proargnames[1:routine.pronargs]) with ordinality n(name,i)
      where input->'arguments' ? n.name;
    execute case when routine.proretset
      then format('select coalesce(jsonb_agg(to_jsonb(r)),''[]'') from %I.%I(%s) r',shop,input->>'name',coalesce(arguments,''))
      else format('select to_jsonb(%I.%I(%s))',shop,input->>'name',coalesce(arguments,'')) end
      into result using input->'arguments';
    perform source_private.follow_shop_revision(ws,website,shop,previous);
    return jsonb_build_object('data',result);
  end if;

  rel_name := input->>'table';
  if rel_name is null or rel_name not in ('products','product_categories','product_reviews','orders','customers','discount_codes',
      'shop_identities','shop_saved_carts','finance_checkout_attempts','simulated_checkouts','cms_record_versions') then
    raise sqlstate 'PT403' using message='Operation denied';
  end if;
  rel := to_regclass(format('%I.%I',shop,rel_name));
  if rel is null then raise sqlstate 'PT503' using message='Shop needs an update'; end if;

  if input->'select'='["*"]' then
    if not has_table_privilege('service_role',rel,'SELECT') then
      raise sqlstate '42501' using message='permission denied';
    end if;
    picked := 'target.*';
  elsif jsonb_typeof(input->'select')='array' then
    select string_agg(source_private.shop_column(rel,value,'SELECT'),',' order by ordinality) into picked
      from jsonb_array_elements_text(input->'select') with ordinality;
  end if;
  if jsonb_array_length(coalesce(input->'where','[]'))>0 then
    condition := source_private.shop_condition(rel,jsonb_build_object('and',input->'where'));
  end if;

  if operation='select' then
    if coalesce((input->>'count')::boolean,false) then
      execute format('select count(*) from %s target where %s',rel,coalesce(condition,'true')) into total;
    end if;
    if not coalesce((input->>'head')::boolean,false) then
      if picked is null then raise sqlstate 'PT400' using message='Choose columns'; end if;
      select string_agg(source_private.shop_column(rel,value->>'column','SELECT')
          || case when value->>'path' is null then '' else format('->%L',value->>'path') end
          || case when (value->>'ascending')::boolean then ' asc' else ' desc' end
          || case value->>'nulls' when 'first' then ' nulls first' when 'last' then ' nulls last' else '' end,
          ',' order by ordinality) into ordering
        from jsonb_array_elements(coalesce(input->'order','[]')) with ordinality;
      execute format('select coalesce(jsonb_agg(to_jsonb(r)),''[]'') from (select %s from %s target where %s %s %s offset %s) r',
        picked,rel,coalesce(condition,'true'),coalesce('order by ' || ordering,''),
        coalesce('limit ' || (input->>'limit')::bigint,''),coalesce((input->>'offset')::bigint,0)) into result;
    end if;
    return jsonb_build_object('data',result,'total',total);
  end if;

  if operation='insert' then
    if jsonb_typeof(input->'rows') is distinct from 'array' then raise sqlstate 'PT400' using message='Nothing to save'; end if;
    select array_agg(distinct k) into names from jsonb_array_elements(input->'rows') r, jsonb_object_keys(r) k;
    if names is null then raise sqlstate 'PT400' using message='Nothing to save'; end if;
    perform source_private.shop_column(rel,n,'INSERT') from unnest(names) n;
    arguments := format('insert into %s as target (%s) select %s from jsonb_populate_recordset(null::%s,$1) body',rel,
      (select string_agg(quote_ident(n),',' order by n) from unnest(names) n),
      (select string_agg(format('body.%I',n),',' order by n) from unnest(names) n),rel);
  elsif operation in ('update','delete') then
    if condition is null then raise sqlstate 'PT400' using message='Choose which rows to change'; end if;
    if operation='delete' then
      if not has_table_privilege('service_role',rel,'DELETE') then
        raise sqlstate '42501' using message='permission denied';
      end if;
      arguments := format('delete from %s target where %s',rel,condition);
    else
      select array_agg(k) into names from jsonb_object_keys(input->'values') k;
      if names is null then raise sqlstate 'PT400' using message='Nothing to save'; end if;
      perform source_private.shop_column(rel,n,'UPDATE') from unnest(names) n;
      arguments := format('update %s target set %s from jsonb_populate_record(null::%s,$1) body where %s',rel,
        (select string_agg(format('%I=body.%I',n,n),',') from unnest(names) n),rel,condition);
    end if;
  else
    raise sqlstate 'PT403' using message='Operation denied';
  end if;

  execute format('with changed as (%s returning %s) select coalesce(jsonb_agg(to_jsonb(changed)),''[]''),count(*) from changed',
    arguments,coalesce(picked,'1 as changed')) into result,total
    using case operation when 'insert' then input->'rows' else input->'values' end;
  if coalesce((input->>'single')::boolean,false) and total>1 then
    raise sqlstate 'PT406' using message='More than one row matched';
  end if;
  perform source_private.follow_shop_revision(ws,website,shop,previous);
  return jsonb_build_object('data',case when picked is not null then result end,'total',total);
end $$;
revoke all on function public.source_shop(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_shop(text,text,text,text,text,jsonb) to service_role;

-- Publishes products and content together, or neither. The website keeps one
-- revision, and one checkpoint, for both.
create function public.source_shop_publish(ws text, website text, actor_id text, session_nonce text,
  operation text, input jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  shop text; marker uuid; live uuid; saved jsonb; outcome jsonb := '{}';
  queues jsonb := coalesce(input->'queues','{}'); selected boolean := coalesce((input->>'selected')::boolean,false);
begin
  if actor_id is null then raise sqlstate 'PT403' using message='Editor required'; end if;
  if operation is null or operation not in ('publish','stage') then raise sqlstate 'PT403' using message='Operation denied'; end if;
  shop := source_private.shop_schema(ws,website,actor_id,session_nonce);
  if exists (select from jsonb_object_keys(queues) k where k not in ('products','product_categories')) then
    raise sqlstate 'PT400' using message='Invalid publication collection';
  end if;
  perform set_config('search_path',shop,true);
  execute format('select revision from %I.cms_publication where id=1',shop) into strict marker;

  if operation='stage' then
    -- The website's snapshot is saved below. The shop only confirms its queue.
    saved := jsonb_build_object('site',ws || '/' || website,'revision',input#>'{snapshot,revision}','collections','{}'::jsonb,'redirects','[]'::jsonb);
    if not selected and queues<>'{}'::jsonb then
      execute format('select %I.cms_stage_reviewed($1,$2,$3)',shop) using queues,marker,saved;
    elsif queues<>'{}'::jsonb then
      execute format('select %I.cms_apply_selection($1,$2,null,$3)',shop) using queues,marker,saved;
    end if;
  elsif not selected and queues<>'{}'::jsonb then
    execute format('select %I.cms_publish_reviewed_at($1,$2)',shop) into outcome using queues,marker;
  elsif queues<>'{}'::jsonb then
    execute format('select %I.cms_apply_selection($1,$2,$3,null)',shop) into outcome using queues,marker,input->'columns';
  else
    -- The functions above lock the marker after their tables. With no products
    -- to publish, lock it here so the website is never locked first.
    execute format('select from %I.cms_publication where id=1 for update',shop);
  end if;

  select revision into strict live from source_private.sites where workspace=ws and slug=website for update;
  if live is distinct from (input->>'liveRevision')::uuid then
    raise sqlstate 'PT409' using message='Published content changed';
  end if;
  if operation='stage' then
    return public.source_staging(ws,website,actor_id,session_nonce,'stage',
      jsonb_build_object('generation',input->'generation','collections',input->'collections','snapshot',input->'snapshot'));
  end if;
  saved := public.source_cms(ws,website,actor_id,session_nonce,'commit',jsonb_build_object(
    'generation',input->'generation','collections',input->'collections','put',input->'put','remove',input->'remove',
    'deletions',input->'deletions','publish',true));
  execute format('update %I.cms_publication set revision=$1 where id=1',shop) using (saved->>'revision')::uuid;
  return saved || jsonb_build_object('published',coalesce((outcome->>'published')::bigint,0));
end $$;
revoke all on function public.source_shop_publish(text,text,text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.source_shop_publish(text,text,text,text,text,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
