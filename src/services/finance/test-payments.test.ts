import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { SupabaseDataStore } from "../cms/supabase-store.js";
import { hasVerifiedPurchase } from "../shop/catalogue.js";
import { listOrdersForShopper } from "../shop/orders.js";

const key = "19f144f0-a30f-49dc-a5b9-37b4771b4390";
test("a test order is marked in history and cannot verify a review", async (t) => {
  const shopper = { scope: "shop" as const, name: "Owner", email: "owner@example.test", customerId: "owner", id: "person" };
  t.after(() => setDataStoreForTests(undefined));
  for (const testPayment of [true, false]) {
    setDataStoreForTests(new MemoryDataStore(async () => {
      const snapshot = cloneSeedCollections();
      snapshot.orders = snapshot.orders.slice(0, 1);
      Object.assign(snapshot.orders[0].values, {
        paymentAttemptId: key, shopCustomerId: shopper.customerId, status: "paid", paymentStatus: "paid", testPayment,
        items: JSON.stringify([{ slug: "service", title: "Service", quantity: 1, unitPrice: 12 }])
      });
      return snapshot;
    }));
    assert.equal((await listOrdersForShopper(shopper))[0].testPayment, testPayment || undefined);
    assert.equal(await hasVerifiedPurchase("service", shopper), !testPayment);
  }
});

test("orders can be read and written before the test payments migration", async () => {
  const orders = collectionRegistry.find(({ id }) => id === "orders")!;
  const timestamp = "2026-12-22T09:30:00.000Z";
  const client = createClient("https://orders-db.invalid", "fixture-only", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      assert.doesNotMatch(String(input) + String(init?.body ?? ""), /test_payment/);
      return Response.json([{ id: "order-1", order_number: "TA-1", created_at: timestamp, updated_at: timestamp }], { headers: { "content-range": "0-0/1" } });
    } }
  });
  const store = new SupabaseDataStore(() => client);
  await store.insertRecords(orders, [{ publishStatus: "not_published", values: { orderNumber: "TA-1", testPayment: false } }]);
  assert.equal((await store.listRecords(orders, { search: "TA" })).total, 1);
});
