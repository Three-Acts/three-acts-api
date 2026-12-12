import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sampleAgency } from "../../domains/agency/sample.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { toOrder } from "../../domains/ecommerce/index.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { listProjectPublishedRecords } from "../cms/project-content.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { createSystemRecord, findRecords, getRecord, publishQueued, updateSystemRecord } from "../cms/service.js";
import { withWorkspace } from "../workspaces.js";
import { listLiveProducts } from "./catalogue.js";
import { checkout, prepareHostedCheckout, previewDiscount, quote, validateCheckout } from "./checkout.js";

const destination = { country: "US", shippingMethod: "domestic" };
const request = {
  customer: { name: "Shopper", email: "shopper@example.test" }, paymentMethod: "card", discountCode: "EDITIONS",
  shipping: { name: "Shopper", address: "1 Fixture", city: "Town", postalCode: "12345", country: "US", method: "domestic" }
};

test("option identity must survive parsing in full, with legacy baskets still accepted", () => {
  const line = { slug: "solo", quantity: 1 };
  assert.deepEqual(validateCheckout({ ...request, lines: [line] }).lines, [line]);
  for (const partial of [{ sku: "SOLO" }, { productId: "one" }, { sku: "", productId: "one" }, { sku: "SOLO", productId: null }]) {
    assert.throws(() => validateCheckout({ ...request, lines: [{ ...line, ...partial }] }), /choose again/);
  }
});

test("a duplicate live SKU on a second slug cannot replace a selected edition", async (t) => {
  const original = process.env;
  process.env = { NODE_ENV: "test", PAYMENT_PROVIDER: "mock" };
  t.after(() => {
    process.env = original;
    setDataStoreForTests(undefined);
  });
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  const products = collectionRegistry.find(({ id }) => id === "products")!;
  const offer = { sku: "SAME", price: 10, currency: "USD", inventory: 1, availability: "in_stock" };
  for (const slug of ["solo", "team"]) {
    await store.insertRecords(products, [{
      id: slug, publishStatus: "queued_to_publish", values: { ...offer, title: slug, slug }
    }]);
    await store.publishQueued(products);
    // SKU uniqueness applies to working copies. A draft rename can leave a
    // second record using the old SKU in its published snapshot.
    if (slug === "solo") {
      const row = await store.getRecord(products, slug);
      assert.ok(row);
      await store.updateRecord(products, { ...row, values: { ...row.values, sku: "DRAFT" }, publishStatus: "draft" });
    }
  }
  const lines = [{ slug: "solo", quantity: 1, sku: "SAME", productId: "solo" }];
  await assert.rejects(quote({ ...destination, lines }), /choose again/);
});

test("project stories cannot reserve the source's edition, stock or discount in a local checkout", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "three-acts-options-"));
  const original = process.env;
  process.env = {
    NODE_ENV: "test", AGENCY_STORE: "memory", CMS_DATA_DIR: dir,
    WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_CONTENT: JSON.stringify({ sourceSite: "shop", collections: ["products"] }),
    WORKSPACE_CEDAR_HOUSE__SITE_REGIONAL_PAYMENT_RETURN_ORIGIN: "https://regional.example.test"
  };
  t.after(async () => {
    process.env = original;
    setAgencyStoreForTests(undefined);
    setDataStoreForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  });
  const agency = sampleAgency();
  const workspace = agency.workspaces.find(({ key }) => key === "cedar-house")!;
  const createdAt = workspace.createdAt;
  workspace.projects = [{ key: "retail", name: "Retail", createdAt }];
  workspace.sites.find(({ slug }) => slug === "shop")!.projectKey = "retail";
  workspace.sites.push({ slug: "regional", name: "Regional", projectKey: "retail", createdAt });
  setAgencyStoreForTests(new MemoryAgencyStore(agency));

  const site = <T>(slug: string, run: () => Promise<T>) =>
    withWorkspace({ headers: { "x-workspace": workspace.key, "x-site": slug } }, true, run);
  for (const slug of ["shop", "regional"]) {
    await site(slug, async () => {
      await createSystemRecord("product-categories", { name: "Editions", slug: "editions" }, "queued_to_publish");
      await publishQueued("product-categories");
      for (const edition of ["solo", "team"]) {
        await createSystemRecord("products", {
          title: edition, slug: edition, sku: `${slug}-${edition}`, category: "editions", shortDescription: "Edition",
          currency: "USD", price: slug === "shop" ? 99 : 10, inventory: edition === "solo" ? 1 : 2, availability: "in_stock"
        }, "queued_to_publish");
      }
      await publishQueued("products");
      await createSystemRecord("discount-codes", {
        code: "EDITIONS", discountType: "percentage", amount: 10, minimumSubtotal: 0, active: true, usageLimit: 1, timesUsed: 0
      });
    });
  }
  const uses = async () => (await findRecords("discount-codes", () => true))[0].values.timesUsed;
  const stock = async () => Object.fromEntries((await listLiveProducts()).map((item) => [item.slug, item.inventory]));
  await site("regional", async () => {
    const shared = await listProjectPublishedRecords("products", {});
    const remote = shared.records.find(({ values }) => values.slug === "solo")!;
    assert.equal(remote.values.price, 99);
    const lines = (await listLiveProducts()).sort((a, b) => a.slug.localeCompare(b.slug))
      .map(({ id, slug, sku }) => ({ productId: id, slug, sku, quantity: 1 }));
    const [solo, team] = lines;
    for (const replacement of [{ productId: remote.id }, { sku: remote.values.sku }]) {
      await assert.rejects(quote({ ...destination, lines: [{ ...solo, ...replacement }] }), /choose again/);
    }

    const quoted = await quote({ ...destination, lines, discountCode: request.discountCode });
    assert.deepEqual(quoted.pricedLines.map(({ sku, unitPrice }) => [sku, unitPrice]), [["regional-solo", 10], ["regional-team", 10]]);
    const input = validateCheckout({ ...request, lines, acceptedQuote: {
      revision: quoted.revision, currency: quoted.currency, totalMinor: Math.round(quoted.breakdown.total * 100)
    } });
    assert.deepEqual(input.lines, lines);
    const prepare = () => prepareHostedCheckout(input, null, randomUUID());
    assert.deepEqual((await prepare()).products.map(({ id, sku }) => [id, sku]), lines.map(({ productId, sku }) => [productId, sku]));

    await updateSystemRecord("products", solo.productId, { sku: "replacement" }, { live: true });
    await assert.rejects(prepare(), /choose again/);
    await assert.rejects(checkout(input, null), /choose again/);
    assert.equal((await previewDiscount("EDITIONS", lines)).valid, false);
    assert.equal((await findRecords("orders", () => true)).length, 0);
    assert.equal(await uses(), 0);
    assert.deepEqual(await stock(), { solo: 1, team: 2 });
    await quote({ ...destination, lines: [team] });

    await updateSystemRecord("products", solo.productId, { sku: solo.sku }, { live: true });
    const { order } = await checkout(input, null);
    assert.deepEqual(order.items.map(({ slug, sku }) => [slug, sku]), lines.map(({ slug, sku }) => [slug, sku]));
    assert.equal(await uses(), 1);
    assert.deepEqual(await stock(), { solo: 0, team: 1 });
    await assert.rejects(quote({ ...destination, lines: [solo] }), /not available/);
    await quote({ ...destination, lines: [team] });
    await updateSystemRecord("orders", order.id, { status: "refunded", paymentStatus: "refunded" });
    const refunded = toOrder(await getRecord("orders", order.id));
    assert.equal(refunded.paymentStatus, "refunded");
    assert.deepEqual(refunded.items, order.items);
  });

  await site("shop", async () => {
    assert.equal((await findRecords("orders", () => true)).length, 0);
    assert.equal(await uses(), 0);
    assert.deepEqual(await stock(), { solo: 1, team: 2 });
  });
});
