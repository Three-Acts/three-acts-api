-- Every object, rule and grant in one schema, with a shop's schema name written as public.
-- A shop and a dedicated site must print exactly the same lines.
-- Usage: psql -v schema=<name>
set search_path = '';
with target as (select oid, nspname from pg_catalog.pg_namespace where nspname = :'schema'),
relations as (select c.* from pg_catalog.pg_class c join target t on c.relnamespace = t.oid),
routines as (select p.* from pg_catalog.pg_proc p join target t on p.pronamespace = t.oid),
acl(kind, name, items) as (
  select 'relation', relname::text, relacl from relations where relkind in ('r','v','m','S','p','f')
  union all select 'column', c.relname || '.' || a.attname, a.attacl from relations c
    join pg_catalog.pg_attribute a on a.attrelid = c.oid where a.attacl is not null
  union all select 'function', oid::regprocedure::text, coalesce(proacl, acldefault('f', proowner)) from routines
), lines(line) as (
  select format('relation %s %s rls=%s force=%s options=%s', relkind, relname, relrowsecurity, relforcerowsecurity, reloptions) from relations
    where relkind <> 'i'
  union all select format('column %s.%s %s %s notnull=%s default=%s identity=%s generated=%s collation=%s', c.relname, a.attnum, a.attname,
      format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attidentity, a.attgenerated, a.attcollation::regcollation)
    from relations c join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    left join pg_catalog.pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum where c.relkind in ('r','v','p')
  union all select format('constraint %s.%s %s validated=%s', c.relname, k.conname, pg_get_constraintdef(k.oid), k.convalidated)
    from relations c join pg_catalog.pg_constraint k on k.conrelid = c.oid
  union all select format('index %s valid=%s', pg_get_indexdef(i.indexrelid), i.indisvalid) from relations c join pg_catalog.pg_index i on i.indrelid = c.oid
  union all select format('trigger %s enabled=%s', pg_get_triggerdef(g.oid), g.tgenabled) from relations c
    join pg_catalog.pg_trigger g on g.tgrelid = c.oid where not g.tgisinternal
  union all select format('policy %s.%s %s %s %s using=%s check=%s', c.relname, p.polname, p.polcmd, p.polpermissive,
      (select array_agg(r::regrole::text order by r::regrole::text) from unnest(p.polroles) r), pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
    from relations c join pg_catalog.pg_policy p on p.polrelid = c.oid
  union all select format('rule %s', pg_get_ruledef(r.oid)) from relations c join pg_catalog.pg_rewrite r on r.ev_class = c.oid
  union all select format('function %s', pg_get_functiondef(oid)) from routines where prokind in ('f','p')
  union all select format('type %s %s %s', typname, typtype, (select array_agg(enumlabel order by enumsortorder) from pg_catalog.pg_enum e where e.enumtypid = y.oid))
    from pg_catalog.pg_type y join target t on y.typnamespace = t.oid
  union all select format('grant %s %s to %s: %s option=%s', a.kind, a.name, case x.grantee when 0 then 'PUBLIC' else x.grantee::regrole::text end, x.privilege_type, x.is_grantable)
    from acl a cross join lateral aclexplode(a.items) x
  union all select format('comment %s %s', c.relname, d.description) from relations c join pg_catalog.pg_description d on d.objoid = c.oid and d.classoid = 'pg_catalog.pg_class'::regclass
)
select replace(replace(replace(line, '''' || nspname || ':'' || ', ''), 'connamespace = ''' || nspname || '''::regnamespace and ', ''), nspname, 'public') as line
from lines cross join target order by line collate "C";
