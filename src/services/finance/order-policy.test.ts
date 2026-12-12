import assert from "node:assert/strict";
import test from "node:test";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { deleteRecord, findRecords, getRecord, saveRecord } from "../cms/service.js";
import { hasVerifiedPurchase } from "../shop/catalogue.js";
import { listOrdersForShopper } from "../shop/orders.js";

test("CMS edits and deletion preserve provider-owned payments while legacy orders still behave as before", async (t) => {
  setDataStoreForTests(new MemoryDataStore(async () => {
    const snapshot = cloneSeedCollections();
    snapshot.orders[0].values = {
      ...snapshot.orders[0].values,
      paymentAttemptId: "19f144f0-a30f-49dc-a5b9-37b4771b4390",
      status: "paid",
      paymentStatus: "paid"
    };
    return snapshot;
  }));
  t.after(() => setDataStoreForTests(undefined));

  const [provider] = await findRecords("orders", ({ values }) => Boolean(values.paymentAttemptId));
  assert.ok(provider);
  await assert.rejects(saveRecord("orders", provider.id, { ...provider, values: { ...provider.values, paymentStatus: "refunded" } }), {
    code: "readonly"
  });
  await assert.rejects(saveRecord("orders", provider.id, { ...provider, values: { ...provider.values, status: "cancelled" } }), {
    code: "validation"
  });
  await assert.rejects(deleteRecord("orders", provider.id), { code: "readonly" });
  const dispatched = await saveRecord("orders", provider.id, {
    ...provider, values: { ...provider.values, status: "fulfilled", trackingNumber: "TX77" }
  });
  assert.equal(dispatched.values.trackingNumber, "TX77");
  assert.equal(dispatched.values.paymentStatus, "paid");
  assert.equal((await getRecord("orders", provider.id)).values.paymentAttemptId, provider.values.paymentAttemptId);
  const [legacy] = await findRecords("orders", ({ values }) => !values.paymentAttemptId);
  assert.ok(legacy);
  assert.equal((await saveRecord("orders", legacy.id, { ...legacy, values: { ...legacy.values, paymentStatus: "refunded" } })).values.paymentStatus, "refunded");
  await deleteRecord("orders", legacy.id);
});

test("history exposes refunds to the owner and only paid purchases verify a new review", async (t) => {
  const shopper = { scope: "shop" as const, name: "Owner", email: "owner@example.test", customerId: "owner", id: "person" };
  t.after(() => setDataStoreForTests(undefined));
  for (const [paymentStatus, refundedTotal] of [["paid", 0], ["partially_refunded", 3], ["refunded", 12]] as const) {
    setDataStoreForTests(new MemoryDataStore(async () => {
      const snapshot = cloneSeedCollections();
      snapshot.orders = snapshot.orders.slice(0, 1);
      const order = snapshot.orders[0];
      order.values = {
        ...order.values, paymentAttemptId: "19f144f0-a30f-49dc-a5b9-37b4771b4390", shopCustomerId: shopper.customerId,
        items: JSON.stringify([{ slug: "service", title: "Service", quantity: 1, unitPrice: 12 }]),
        total: 12, status: paymentStatus === "refunded" ? "refunded" : "paid", paymentStatus, refundedTotal
      };
      return snapshot;
    }));
    const [order] = await listOrdersForShopper(shopper);
    assert.equal(order.paymentStatus, paymentStatus);
    assert.equal(order.refundedTotal ?? 0, refundedTotal);
    assert.equal(await hasVerifiedPurchase("service", shopper), paymentStatus === "paid");
    assert.deepEqual(await listOrdersForShopper({ ...shopper, customerId: "another" }), []);
    if (refundedTotal) {
      const record = await getRecord("orders", order.id);
      await assert.rejects(saveRecord("orders", record.id, { ...record, values: { ...record.values, paymentStatus: "paid" } }), {
        code: "readonly"
      });
    }
  }
});
