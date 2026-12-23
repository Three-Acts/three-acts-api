import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { shopError, translateShopRequest } from "./shared-shop.js";

type Call = ReturnType<typeof translateShopRequest>;

/** What the real client's requests become. */
function capture() {
  const calls: Call[] = [];
  const client = createClient("https://shop.invalid", "shop", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (address, init = {}) => {
      try {
        calls.push(translateShopRequest(init.method ?? "GET", new URL(String(address)), new Headers(init.headers), init.body ? JSON.parse(String(init.body)) : undefined));
      } catch (error) {
        return Response.json({ message: (error as Error).message }, { status: 400 });
      }
      return Response.json([]);
    } }
  });
  return { client, calls };
}

test("translates reads with filters, search, order and paging", async () => {
  const { client, calls } = capture();
  await client.from("products").select("*", { count: "exact" })
    .not("published_data", "is", null).in("publish_status", ["published", "a,b"])
    .or('title.ilike.%tea\\, "pot"%,published_data->>sku.ilike.%x."y%')
    .order("published_data->title", { ascending: false, nullsFirst: false }).order("id").range(20, 29);
  assert.deepEqual(calls, [{ operation: "select", input: {
    table: "products", select: ["*"], count: true, limit: 10, offset: 20,
    order: [{ column: "published_data", path: "title", ascending: false, nulls: "last" }, { column: "id", ascending: true }],
    where: [
      { column: "published_data", not: true, op: "null" },
      { column: "publish_status", op: "in", values: ["published", "a,b"] },
      { or: [{ column: "title", op: "ilike", value: '%tea, "pot"%' }, { column: "published_data", path: "sku", op: "ilike", value: '%x."y%' }] }
    ]
  } }]);
});

test("keeps filter values as plain text", async () => {
  const { client, calls } = capture();
  const text = "not.eq.1,or=(id.eq.2)&select=*";
  await client.from("orders").select("id").eq("order_number", text).maybeSingle();
  await client.from("orders").select("id", { count: "exact", head: true }).lte("placed_at", "2026-01-01T00:00:00+02:00");
  assert.deepEqual(calls[0].input.where, [{ column: "order_number", op: "eq", value: text }]);
  assert.deepEqual(calls[1].input, { table: "orders", count: true, head: true, select: ["id"], where: [{ column: "placed_at", op: "lte", value: "2026-01-01T00:00:00+02:00" }] });
});

test("translates writes and functions", async () => {
  const { client, calls } = capture();
  await client.from("orders").insert([{ id: 1 }, { id: 2 }]).select("id,total");
  await client.from("orders").insert({ id: 1 });
  await client.from("orders").update({ status: "paid" }).eq("id", 1).select().single();
  await client.from("orders").delete().eq("id", 1);
  await client.rpc("shopper_orders", { owner_id: null });
  const where = [{ column: "id", op: "eq", value: "1" }];
  assert.deepEqual(calls, [
    { operation: "insert", input: { table: "orders", select: ["id", "total"], rows: [{ id: 1 }, { id: 2 }] } },
    { operation: "insert", input: { table: "orders", rows: [{ id: 1 }] } },
    { operation: "update", input: { table: "orders", select: ["*"], where, single: true, values: { status: "paid" } } },
    { operation: "delete", input: { table: "orders", where } },
    { operation: "call", input: { name: "shopper_orders", arguments: { owner_id: null } } }
  ]);
});

test("refuses what it can't translate exactly", async () => {
  const { client, calls } = capture();
  const requests = [
    () => client.from("orders").select("id,customers(email)"),
    () => client.from("orders").select("alias:id"),
    () => client.from("orders").select("published_data->x"),
    () => client.from("orders").select().gt("total", 1),
    () => client.from("orders").select().is("active", true),
    () => client.from("orders").select().or("id.eq.1,and(id.eq.2,total.eq.3)"),
    () => client.from("orders").select().order("id", { referencedTable: "customers" }),
    () => client.from("orders").upsert({ id: 1 }),
    () => client.from("orders").upsert({ id: 1 }, { onConflict: "id", ignoreDuplicates: true }),
    () => client.from("orders").update({ total: 1 }).eq("id", 1).order("id").limit(1),
    () => client.rpc("shopper_orders", {}, { get: true }),
    () => client.rpc("shopper_orders").eq("id", 1),
    () => client.schema("other").from("../rpc/source_cms").select()
  ];
  for (const request of requests) {
    const { error } = await request();
    assert.match(String(error?.message), /Shared shops don’t support/, request.toString());
  }
  await assert.rejects(async () => { const { error } = await client.storage.from("media").remove(["a"]); throw error; }, /Shared shops don’t support/);
  assert.deepEqual(calls, []);
});

test("a missing or outdated installation never looks like a missing table", () => {
  for (const code of ["PGRST202", "PT503"]) assert.match(String((shopError({ code }) as Error).message), /006_shops\.sql/);
  const conflict = { code: "23505" };
  assert.equal(shopError(conflict), conflict);
});
