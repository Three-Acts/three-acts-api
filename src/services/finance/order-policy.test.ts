import assert from "node:assert/strict";
import test from "node:test";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { deleteRecord, findRecords, getRecord, saveRecord } from "../cms/service.js";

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
