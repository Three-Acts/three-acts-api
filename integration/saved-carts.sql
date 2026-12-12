-- Exercise the same owner and revision predicates used by savedCartStore.
begin;

do $$
declare
  caller text;
begin
  if not (select relrowsecurity from pg_class where oid = 'public.shop_saved_carts'::regclass) then
    raise exception 'Saved carts require row-level security';
  end if;
  foreach caller in array array['anon', 'authenticated', 'outside_client'] loop
    if has_table_privilege(caller, 'public.shop_saved_carts', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') then
      raise exception 'Role % retained a direct saved-cart grant', caller;
    end if;
    execute format('set local role %I', caller);
    begin
      perform snapshot from public.shop_saved_carts;
      raise exception 'Role % could query saved carts', current_user;
    exception when insufficient_privilege then null;
    end;
    begin
      update public.shop_saved_carts set receipts = '[]';
      raise exception 'Role % could update saved carts', current_user;
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;
end $$;

set local role service_role;
do $$
declare
  first_member uuid := public.register_shop_customer('First', 'cart-first@example.test', 'fixture', false);
  second_member uuid := public.register_shop_customer('Second', 'cart-second@example.test', 'fixture', false);
  original jsonb := '{"cart":{"lines":[{"slug":"book","quantity":1}]},"lineRevisions":{"book":"initial"}}';
  merged jsonb := '{"cart":{"lines":[{"slug":"book","quantity":2}]},"lineRevisions":{"book":"combined"}}';
  receipt jsonb := '[{"guest":"device-digest","lines":["line-digest"]}]';
  written bigint;
begin
  insert into public.shop_saved_carts (site, customer_id, revision, snapshot) values
    ('fixture/main', first_member, 1, original),
    ('fixture/shop', first_member, 1, original),
    ('fixture/main', second_member, 1, original);

  begin
    insert into public.shop_saved_carts (site, customer_id, revision, snapshot)
      values ('fixture/main', first_member, 1, merged);
    raise exception 'A competing first write duplicated a member cart';
  exception when unique_violation then null;
  end;
  begin
    insert into public.shop_saved_carts (site, customer_id, revision, snapshot)
      values ('fixture/main', gen_random_uuid(), 1, original);
    raise exception 'A cart without a shop identity was accepted';
  exception when foreign_key_violation then null;
  end;

  update public.shop_saved_carts set revision = 2, snapshot = merged, receipts = receipt
    where site = 'fixture/main' and customer_id = first_member and revision = 1
    returning revision into strict written;
  if written <> 2 then raise exception 'Current revision did not advance'; end if;

  update public.shop_saved_carts set revision = 2, snapshot = original, receipts = '[]'
    where site = 'fixture/main' and customer_id = first_member and revision = 1;
  if found then raise exception 'A stale writer replaced the acknowledged cart'; end if;
  if not exists (select from public.shop_saved_carts where site = 'fixture/main' and customer_id = first_member
      and revision = 2 and snapshot = merged and receipts = receipt) then
    raise exception 'Saved quantities, line revisions or merge receipt changed';
  end if;
  if (select count(*) from public.shop_saved_carts where revision = 1 and snapshot = original and receipts = '[]'
      and ((site = 'fixture/shop' and customer_id = first_member)
        or (site = 'fixture/main' and customer_id = second_member))) <> 2 then
    raise exception 'A save crossed a site or customer boundary';
  end if;

  delete from public.shop_identities where customer_id = first_member;
  if exists (select from public.shop_saved_carts where customer_id = first_member)
    or not exists (select from public.shop_saved_carts where customer_id = second_member and site = 'fixture/main') then
    raise exception 'Identity deletion did not clear exactly its own saved carts';
  end if;
end $$;
rollback;
\echo 'Verified saved-cart role grants, site and customer separation, conditional writes and identity deletion.'
