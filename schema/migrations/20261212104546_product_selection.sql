begin;

-- finance_reserve_checkout has already locked every selected product by ID
-- and verified its live slug and price. Check pinned editions in the same
-- transaction, including preorders. Failure rolls back stock and code use.
create or replace function public.finance_check_product_selection()
returns trigger language plpgsql set search_path = '' as $$
declare
  line jsonb;
begin
  for line in select item from jsonb_array_elements(new.products) as item where item ? 'sku' loop
    if nullif(btrim(line->>'sku'), '') is null
      or not exists (
        select from public.products p where p.id = (line->>'id')::uuid
          and p.published_data->>'sku' = line->>'sku'
      )
      or exists (
        select from public.products p where p.id <> (line->>'id')::uuid
          and p.published_data->>'availability' <> 'discontinued'
          and (p.published_data->>'sku' = line->>'sku' or p.published_data->>'slug' = line->>'slug')
      )
    then
      raise sqlstate 'PT409' using message = 'The selected product changed. Review your cart and choose again.';
    end if;
  end loop;
  return new;
end;
$$;

revoke all on function public.finance_check_product_selection() from public;
do $$
declare
  browser_role text;
begin
  for browser_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on function public.finance_check_product_selection() from %I', browser_role);
  end loop;
end;
$$;

drop trigger if exists finance_check_product_selection on public.finance_checkout_attempts;
create trigger finance_check_product_selection before insert on public.finance_checkout_attempts
  for each row when (new.products @? '$[*].sku') execute function public.finance_check_product_selection();

commit;
