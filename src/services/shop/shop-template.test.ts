import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { shopStep, shopTemplate, shopTemplateSql, SHOP_PLACEHOLDER } from "../../../scripts/shop-template.js";

test("the shared shop template matches the dedicated site migrations", () => {
  const saved = readFileSync(join(import.meta.dirname, "../../../schema/shared/007_shop_template.sql"), "utf8");
  assert.ok(saved === shopTemplateSql(), "Run `npm run schema:shops > schema/shared/007_shop_template.sql`.");
});

test("every step names only its own schema", () => {
  for (const { name, statements } of shopTemplate()) {
    assert.doesNotMatch(statements, /\bpublic\.|'public'|\bschema public\b/, name);
    assert.doesNotMatch(statements, /^(?:begin|commit);/m, name);
  }
});

test("moves quoted names, catalog checks and lock names, and keeps the PUBLIC role", () => {
  const { statements } = shopStep("fixture.sql", `begin;
select to_regclass('public.orders') where 'public' = nspname;
do $$ begin if not exists (select 1 from pg_constraint where conname = 'orders_check') then null; end if; end $$;
select pg_advisory_xact_lock(hashtextextended('a:' || key, 0));
revoke all on function public.x() from public, anon;
commit;`);
  const shop = SHOP_PLACEHOLDER;
  assert.equal(statements, `select to_regclass('${shop}.orders') where '${shop}' = nspname;
do $$ begin if not exists (select 1 from pg_constraint where connamespace = '${shop}'::regnamespace and conname = 'orders_check') then null; end if; end $$;
select pg_advisory_xact_lock(hashtextextended('${shop}:' || 'a:' || key, 0));
revoke all on function ${shop}.x() from public, anon;`);
});

test("refuses anything that could reach outside one shop", () => {
  for (const sql of [
    `select "public"."orders";`,
    "select 1 from pg_trigger where tgname = 'x';",
    "select 1 from information_schema.tables;",
    "select pg_advisory_lock(1);",
    "create extension pgcrypto;",
    "alter role service_role set x = 1;",
    "update orders set total = 0;",
    "delete from orders;",
    `select '${SHOP_PLACEHOLDER}';`
  ]) assert.throws(() => shopStep("fixture.sql", sql), /shop template/, sql);
});
