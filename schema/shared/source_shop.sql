-- Part of 007_shop_template.sql. Don't apply this file by itself. After a change
-- here, run `npm run schema:shops` as after a new migration.

-- Reads and writes one table, or calls one function, in the website's own shop.
-- Publishing isn't available here: it has to include the website's content.
create or replace function public.source_shop(ws text, website text, actor_id text, session_nonce text,
  operation text, input jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  shop text; rel regclass; rel_name text; previous uuid; result jsonb; total bigint;
  picked text; condition text; ordering text; names text[]; routine record; arguments text;
begin
  if coalesce((input->>'archived')::boolean,false) then
    -- Payments that were under way when a site was archived still settle there.
    -- Nothing else can be read or changed, and no checkout can start.
    if actor_id is not null or not coalesce(
      (operation='select' and input->>'table'='finance_checkout_attempts') or
      (operation='call' and input->>'name' in ('finance_claim_recovery','finance_defer_recovery','finance_record_session',
        'finance_settle_checkout','finance_flag_payment','finance_record_refund')),false) then
      raise sqlstate 'PT403' using message='Operation denied';
    end if;
    select s.schema_name into shop from source_private.shops s where s.workspace=ws and s.site=website
      and s.position=(select max(t.position) from source_private.shop_template t);
    if not found then raise sqlstate 'PT503' using message='Shop needs an update'; end if;
  else
    shop := source_private.shop_schema(ws,website,actor_id,session_nonce);
  end if;
  -- Triggers without their own search path see this shop and nothing else.
  perform set_config('search_path',shop,true);
  execute format('select revision from %I.cms_publication where id=1',shop) into strict previous;

  if operation='call' then
    if input->>'name' not in ('register_shop_customer','shopper_orders','platform_site_ready',
        'finance_reserve_checkout','finance_record_session','finance_settle_checkout','finance_record_refund',
        'finance_close_checkout','finance_flag_payment','finance_handle_late_payment',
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
