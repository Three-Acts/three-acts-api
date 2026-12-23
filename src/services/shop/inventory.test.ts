import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { availabilityLabel, isPurchasable, toProduct } from "../../contracts/commerce/index.js";
import { CmsError, type CmsRecord } from "../../domains/cms-schema/index.js";
import { seedCollections, seedRecord } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { createRecord, getRecord, importRecords, importUpdates, listPublishedRecords, publishQueued, saveRecord, setPublishStatus, updateSystemRecord } from "../cms/service.js";
import { findDiscount, getLiveProduct } from "./catalogue.js";
import { quote } from "./checkout.js";

const product = { ...seedCollections.products[0].values, slug: "consultation", sku: "CONSULT", title: "Consultation", inventory: 5, price: 349.99, availability: "in_stock" };
const promotion = { code: " save10 ", discountType: "percentage", amount: 10, active: true };
const createdAt = "2026-01-01T00:00:00Z";
const one = seedRecord({ id: "one", createdAt, values: product });
const request = (quantity = 1, discountCode?: string) => quote({ lines: [{ slug: product.slug, quantity }], country: "US", shippingMethod: "domestic", discountCode });

function setup(t: TestContext, products: CmsRecord[] = [one], codes: CmsRecord[] = []) {
  const env = process.env;
  process.env = { NODE_ENV: "test" };
  setDataStoreForTests(new MemoryDataStore(() => ({ products, "product-categories": seedCollections["product-categories"], "discount-codes": codes })));
  t.after(() => {
    setDataStoreForTests(undefined);
    process.env = env;
  });
}

test("draft and CSV reject bad numbers before writing a single row", async t => {
  setup(t, []);
  const [draft] = await importRecords("products", [product]);
  for (const [bad, message] of [
    [{ inventory: 2.5 }, /whole number/], [{ inventory: -1 }, /zero or more/],
    [{ inventory: "1.0000000000000000001" }, /whole number/],
    [{ price: "349.999" }, /two decimal/], [{ price: 1_000_000 }, /999999.99/],
    [{ price: -0.01 }, /999999.99/], [{ price: "0.00000000000000000001" }, /two decimal/]
  ] as const) {
    await assert.rejects(saveRecord("products", draft.id, { ...draft, values: { ...product, ...bad } }), message);
    await assert.rejects(importRecords("products", [{ title: "First" }, { ...bad }]), message);
  }
  assert.deepEqual((await getRecord("products", draft.id)).values, draft.values);
});

test("blank and zero stock import as unavailable drafts, preorder remains an explicit choice", async t => {
  setup(t, []);
  for (const inventory of ["", 0]) {
    const [draft] = await importRecords("products", [{ ...product, slug: "offer" + inventory, sku: "offer" + inventory, inventory }]);
    assert.equal(draft.values.inventory, 0);
    await assert.rejects(setPublishStatus("products", [draft.id], "queued_to_publish"), /Enter available units/);
    await saveRecord("products", draft.id, { ...draft, publishStatus: "queued_to_publish", values: { ...draft.values, availability: "out_of_stock" } });
    await publishQueued("products");
    const offer = await getLiveProduct(String(draft.values.slug));
    assert.ok(offer && !isPurchasable(offer));
    assert.equal(availabilityLabel(offer), "Out of stock");
  }
  const [preorder] = await importRecords("products", [{ ...product, inventory: 0, availability: "preorder" }]);
  await setPublishStatus("products", [preorder.id], "queued_to_publish");
  await publishQueued("products");
  assert.equal((await request(2)).breakdown.itemCount, 2);
});

test("working holds affect public stock only and stale product saves cannot restore a reservation", async t => {
  setup(t);
  const held = await saveRecord("products", one.id, { ...one, values: { ...product, title: "Private", price: 1, inventory: 1 } });
  const live = (await listPublishedRecords("products", {})).records[0];
  assert.deepEqual([live.values.title, live.values.inventory, live.values.price, live.liveValues], ["Consultation", 1, 349.99, undefined]);
  assert.equal(held.liveValues?.inventory, 5);
  await assert.rejects(request(2), /Only 1 left/);
  assert.equal((await request()).breakdown.total, 349.99);
  const raised = await saveRecord("products", one.id, { ...held, values: { ...held.values, inventory: 8 } });
  assert.equal((await getLiveProduct(product.slug))?.inventory, 5);
  await updateSystemRecord("products", one.id, { inventory: 4 }, { live: true });
  await assert.rejects(saveRecord("products", one.id, raised), (err) => err instanceof CmsError && err.code === "conflict");
  assert.equal((await getLiveProduct(product.slug))?.inventory, 4);
});

test("accepted cent and whole prices publish and quote at their exact selling amount", async t => {
  setup(t);
  for (const price of [349.99, 350, 0.29, 999_999.99]) {
    const record = await getRecord("products", one.id);
    await saveRecord("products", one.id, { ...record, publishStatus: "queued_to_publish", values: { ...product, price } });
    await publishQueued("products");
    assert.equal((await getLiveProduct(product.slug))?.price, price);
    assert.equal((await request()).breakdown.total, price);
  }
});

test("legacy drafts are revalidated before publication and malformed live offers fail closed", async t => {
  const broken = { ...product, inventory: 1.5, price: 349.999 };
  setup(t, [{ ...one, publishStatus: "queued_to_publish", values: broken, liveValues: broken }]);
  await assert.rejects(publishQueued("products"), /two decimal places.*whole number/);
  await assert.rejects(request(), /price is invalid/);
  for (const patch of [{ price: null }, { price: "invalid" }, { inventory: 0 }, { inventory: 2.5 }]) {
    const item = toProduct({ ...one, values: { ...product, ...patch } });
    assert.equal(isPurchasable(item), false);
    assert.equal(availabilityLabel(item), "Out of stock");
  }
});

test("a discount code without a type is refused on save, and one already stored is refused everywhere", async t => {
  const untyped = seedRecord({ id: "untyped", createdAt, values: { code: "NOTYPE", amount: 50, active: true } });
  setup(t, [{ ...one, publishStatus: "published", liveValues: one.values }], [untyped]);
  await assert.rejects(createRecord("discount-codes", { code: "NEW", amount: 50, active: true }),
    { message: "Choose a discount type: percentage, fixed amount or free shipping." });
  // Source creates an empty code and fills it in afterwards.
  await createRecord("discount-codes");
  const unavailable = "That discount code is unavailable. Contact the store for help.";
  assert.deepEqual(await findDiscount("notype"), { reason: unavailable });
  await assert.rejects(request(1, "NOTYPE"), { message: unavailable });
});

test("authoring, same-file conflicts, skip-existing imports and redemption agree on Unicode keys", async t => {
  setup(t);
  const [record, other] = await importRecords("discount-codes", [promotion, { ...promotion, code: "\ufeff\tStraße \u00a0" }]);
  assert.deepEqual([record.values.code, other.values.code], ["SAVE10", "STRASSE"]);
  const revised = await saveRecord("discount-codes", record.id, { ...record, values: { ...promotion, code: " Save10 " } });
  assert.equal(revised.values.code, "SAVE10");
  await assert.rejects(saveRecord("discount-codes", other.id, { ...other, values: promotion }), (err) =>
    err instanceof CmsError && (err.details as { existingId: string }).existingId === record.id);
  await assert.rejects(importRecords("discount-codes", [{ ...promotion, code: " strasse " }]), /STRASSE/);
  await assert.rejects(importRecords("discount-codes", [{ ...promotion, code: " Launch " }, { ...promotion, code: "LAUNCH" }]), /unique/);
  assert.deepEqual(await importRecords("discount-codes", [promotion], { onExisting: "skip" }), []);
  const updated = await importUpdates("discount-codes", "code", [{ code: " Straße ", description: "Renamed" }]);
  assert.equal(updated.records[0].id, other.id);
  assert.equal(updated.records[0].values.description, "Renamed");
  for (const code of ["SAVE10", " save10 ", "sTrAße", "STRASSE"]) {
    const result = await findDiscount(code);
    assert.ok("record" in result);
    assert.equal(result.record.id, code.includes("10") ? record.id : other.id);
    assert.equal((await request(1, code)).breakdown.discountTotal, 35);
  }
});

test("ambiguous legacy promotions cannot redeem an arbitrary first match", async t => {
  setup(t, [one], [seedRecord({ id: "first", createdAt, values: promotion }),
    seedRecord({ id: "second", createdAt, values: { ...promotion, code: "SAVE10", active: false } })]);
  await assert.rejects(request(1, "save10"), /unavailable/);
});
