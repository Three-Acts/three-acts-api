-- Apply per site during a quiet checkout window. See docs/shop-validation.md for repairs.
begin;
lock table public.products, public.discount_codes in share row exclusive mode;

-- ECMAScript trim() code points, then Unicode uppercase using ICU's root locale.
-- The API persists this key in code itself. Keep the existing partial unique
-- index so concurrent inserts cannot claim the same non-empty promotion.
create or replace function public.cms_discount_key(code text)
returns text language sql immutable strict set search_path = '' as $$
  select upper(btrim(code,
    U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'
  ) collate pg_catalog."und-x-icu");
$$;
revoke all on function public.cms_discount_key(text) from public;

do $$
declare
  browser_role text;
  collisions text;
  invalid_products text;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on function public.cms_discount_key(text) from %I', browser_role);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.cms_discount_key(text) to service_role;
  end if;

  select string_agg(format('%L (%s)', code_key, ids), ', ' order by code_key)
  into collisions from (
    select public.cms_discount_key(code) as code_key, string_agg(id::text, ', ' order by id) as ids
    from public.discount_codes
    where public.cms_discount_key(code) <> ''
    group by public.cms_discount_key(code) having count(*) > 1
  ) conflicts;
  if collisions is not null then
    raise exception 'Duplicate discount codes in site database %: %', current_database(), collisions
      using hint = 'Choose distinct codes for the listed promotion IDs, including inactive ones, and retry. See docs/shop-validation.md.';
  end if;

  -- Identify both the affected products and the version to repair. Never
  -- round an amount, invent stock or silently promote an editorial change.
  select string_agg(format('%s (%s)', id, problem), ', ' order by id)
  into invalid_products from (
    select id, case
      when price not between 0 and 999999.99 or price <> trunc(price, 2) then 'working price'
      when inventory not between 0 and 9007199254740991 or inventory <> trunc(inventory)
        or (inventory is null and published_data->>'availability' in ('in_stock', 'low_stock')) then 'working inventory'
      when published_data is null then null
      when jsonb_typeof(published_data->'price') is distinct from 'number' then 'published price'
      when (published_data->>'price')::numeric not between 0 and 999999.99
        or (published_data->>'price')::numeric <> trunc((published_data->>'price')::numeric, 2) then 'published price'
      when jsonb_typeof(published_data->'inventory') is distinct from 'number' then 'published inventory'
      when (published_data->>'inventory')::numeric not between 0 and 9007199254740991
        or (published_data->>'inventory')::numeric <> trunc((published_data->>'inventory')::numeric)
        or ((published_data->>'inventory')::numeric = 0 and published_data->>'availability' in ('in_stock', 'low_stock')) then 'published inventory'
    end as problem
    from public.products
  ) products_to_check where problem is not null;
  if invalid_products is not null then
    raise exception 'Invalid products in site database %: %', current_database(), invalid_products
      using hint = 'Fix the indicated field and version, then retry. See docs/shop-validation.md.';
  end if;
end $$;

update public.discount_codes set code = public.cms_discount_key(code)
  where code is distinct from public.cms_discount_key(code);
alter table public.discount_codes drop constraint if exists discount_codes_canonical;
alter table public.discount_codes add constraint discount_codes_canonical
  check (code = public.cms_discount_key(code));

alter table public.products drop constraint if exists products_inventory_units;
alter table public.products add constraint products_inventory_units
  check (inventory between 0 and 9007199254740991 and inventory = trunc(inventory));
alter table public.products drop constraint if exists products_price_cents;
alter table public.products add constraint products_price_cents
  check (price between 0 and 999999.99 and price = trunc(price, 2));
commit;
