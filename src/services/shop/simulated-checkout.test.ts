import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import type { CheckoutResponse } from "../../domains/ecommerce/index.js";
import checkoutRoute from "../../routes/shop/checkout.js";
import { signAccountLink } from "../auth/account-links.js";
import { MemoryIdentityStore, setIdentityStoreForTests } from "../auth/identity-store.js";
import { signIn, signUp, updateAccount } from "../auth/service.js";
import { FileDataStore } from "../cms/file-store.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { SupabaseDataStore } from "../cms/supabase-store.js";
import { createSystemRecord, deleteRecord, findRecords, getRecord, saveRecord, updateSystemRecord } from "../cms/service.js";
import { ApiError, type ApiResponse } from "../http.js";
import { importPeople, setPasswordFromLink } from "../people/service.js";
import { siteKey } from "../workspaces.js";
import { checkout, validateCheckout } from "./checkout.js";
import { getOrderForShopper, listOrdersForShopper } from "./orders.js";

const key = () => `simulated:${randomUUID()}`;

async function fixture(t: TestContext, units = 2, directory?: string) {
  const previous = process.env;
  process.env = { ...previous, PAYMENT_PROVIDER: "mock", AUTH_SECRET: "fixture-secret", SHOP_OPEN_PASSWORDS: "false" };
  delete process.env.SHOP_PRICING;
  const seed = cloneSeedCollections();
  const product = seed.products.find(({ values }) => values.slug === "web-app")!;
  product.values = { ...product.values, inventory: units, price: 25, currency: "USD", availability: "low_stock" };
  product.liveValues = { ...product.values, inventory: units + 1 };
  product.publishStatus = "draft";
  const store = directory
    ? new FileDataStore({ dir: directory, loadSeed: () => seed, seedIfMissing: true })
    : new MemoryDataStore(() => seed);
  const identities = new MemoryIdentityStore();
  setIdentityStoreForTests(identities);
  setDataStoreForTests(store);
  t.after(() => {
    process.env = previous;
    setIdentityStoreForTests(undefined);
    setDataStoreForTests(undefined);
  });
  const promo = await createSystemRecord("discount-codes", {
    code: "SIM100", active: true, discountType: "percentage", amount: 100, minimumSubtotal: 0, usageLimit: 1, timesUsed: 0
  });
  const input = validateCheckout({
    lines: [{ slug: "web-app", quantity: 2 }],
    customer: { email: "demo@example.test", name: "Guest", phone: "5550101" },
    shipping: { name: "Guest", address: "1 Test Road", city: "Cape Town", postalCode: "8000", country: "ZA", method: "collection" },
    paymentMethod: "card", discountCode: "SIM100", marketingOptIn: true, marketingOptInChanged: true
  });
  async function counts() {
    const current = await getRecord("products", product.id);
    const discount = await getRecord("discount-codes", promo.id);
    const orders = await findRecords("orders", ({ values }) => values.customerEmail === input.customer.email);
    return [current.values.inventory, current.liveValues?.inventory, discount.values.timesUsed, orders.length];
  }
  return { store, input, counts, product, identities };
}

test("a lost last-unit success replays through the route, even after a file store restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "simulated-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { input, counts } = await fixture(t, 2, dir);
  const id = key();
  async function send(value = id, authorization?: string) {
    let result!: ApiResponse<CheckoutResponse>;
    await checkoutRoute({
      method: "POST", body: input, headers: { "idempotency-key": value, authorization }
    } as unknown as VercelRequest, {
      setHeader() {}, status() { return this; }, json(body: ApiResponse<CheckoutResponse>) { result = body; return this; }
    } as unknown as VercelResponse);
    return result;
  }
  const first = await send();
  assert.ok(first.ok, JSON.stringify(first));
  assert.equal(first.data.order.total, 0);
  assert.equal(first.data.order.simulated, true);
  setDataStoreForTests(new FileDataStore({ dir }));
  assert.deepEqual(await send(), first);
  assert.deepEqual(await counts(), [0, 1, 1, 1]);
  const changed = await send(randomUUID());
  assert.ok(!changed.ok && changed.error.code === "payment_mode_changed");
  const invalid = await send(id, "Bearer invalid");
  assert.ok(!invalid.ok && invalid.error.code === "unauthorized");
  await assert.rejects(checkout({ ...input, notes: "changed" }, null, id), { code: "idempotency_conflict" });
});

test("competing demo purchases consume the final units and promotion together", async (t) => {
  const { store, input, counts } = await fixture(t);
  const list = store.listRecords.bind(store);
  store.listRecords = async (collection, options) => {
    if (collection.id === "orders") await new Promise((resolve) => setTimeout(resolve, 5));
    return list(collection, options);
  };
  const id = key();
  const [order, other, replay] = await Promise.allSettled([
    checkout(input, null, id), checkout(input, null, key()), checkout(input, null, id)
  ]);
  assert.equal(order.status, "fulfilled");
  assert.equal(other.status, "rejected");
  assert.deepEqual(replay, order);
  assert.deepEqual(await counts(), [0, 1, 1, 1]);
});

test("a failed ledger write rolls back the order, stock, promotion and customer edits", async (t) => {
  const { store, input, counts } = await fixture(t);
  const { user } = await signUp({ ...input.customer, password: "my-fixture-password" });
  const customer = () => getRecord("customers", user.customerId!);
  const before = await customer();
  const insert = store.insertRecords.bind(store);
  store.insertRecords = (collection, rows) => {
    if (collection.id === ".simulated-checkouts") throw new Error("write failed");
    return insert(collection, rows);
  };
  await assert.rejects(checkout(input, user, key()), /write failed/);
  assert.deepEqual(await counts(), [2, 3, 0, 0]);
  assert.deepEqual((await customer()).values, before.values);
});

test("a file-system write failure leaves no phantom receipt or order in memory or after restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "simulation-write-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { input, counts } = await fixture(t, 2, dir);
  const blocked = join(dir, "orders.json.tmp");
  const id = key();
  await counts();
  await mkdir(blocked);
  await assert.rejects(checkout(input, null, id), { code: "EISDIR" });
  assert.deepEqual(await counts(), [2, 3, 0, 0]);
  await rm(blocked, { recursive: true });
  setDataStoreForTests(new FileDataStore({ dir }));
  assert.deepEqual(await counts(), [2, 3, 0, 0]);
  const result = await checkout(input, null, id);
  assert.deepEqual(await checkout(input, null, id), result);
  assert.deepEqual(await counts(), [0, 1, 1, 1]);
});

test("preorder lines do not gain stock when an awaiting simulation is cancelled", async (t) => {
  const { input, product, counts } = await fixture(t);
  await updateSystemRecord("products", product.id, { availability: "preorder" }, { live: true });
  const { order } = await checkout({ ...input, paymentMethod: "eft" }, null, key());
  assert.deepEqual(await counts(), [2, 3, 1, 1]);
  const saved = await getRecord("orders", order.id);
  await saveRecord("orders", order.id, { ...saved, values: { ...saved.values, status: "cancelled" } });
  assert.deepEqual(await counts(), [2, 3, 0, 1]);
});

test("only pending simulation releases and a cancelled order cannot be revived", async (t) => {
  const { input, counts, product } = await fixture(t);
  const pending = { ...input, paymentMethod: "eft" as const };
  const { order } = await checkout(pending, null, key());
  const saved = await getRecord("orders", order.id);
  await assert.rejects(deleteRecord("orders", order.id), /Cancel the pending order/);
  const cancelled = { ...saved, values: { ...saved.values, status: "cancelled" } };
  await Promise.all([saveRecord("orders", order.id, cancelled), saveRecord("orders", order.id, cancelled)]);
  await assert.rejects(saveRecord("orders", order.id, saved), /stock was released/);
  assert.deepEqual(await counts(), [2, 3, 0, 1]);
  assert.equal((await getRecord("products", product.id)).values.availability, "low_stock");
  const paid = await checkout(input, null, key());
  const record = await getRecord("orders", paid.order.id);
  await saveRecord("orders", record.id, { ...record, values: { ...record.values, status: "cancelled" } });
  assert.deepEqual(await counts(), [0, 1, 1, 2]);
});

for (const backend of ["memory", "file"] as const) {
  test(`${backend} keeps receipt numbers reserved after deleting cancelled and paid orders`, async (t) => {
    const dir = backend === "file" ? await mkdtemp(join(tmpdir(), "simulation-history-")) : undefined;
    if (dir) t.after(() => rm(dir, { recursive: true, force: true }));
    const { input, counts } = await fixture(t, 4, dir);
    const pending = { ...input, paymentMethod: "eft" as const };
    const pendingKey = key();
    const original = await checkout(pending, null, pendingKey);
    const saved = await getRecord("orders", original.order.id);
    await saveRecord("orders", saved.id, { ...saved, values: { ...saved.values, status: "cancelled" } });
    await deleteRecord("orders", saved.id);
    if (dir) setDataStoreForTests(new FileDataStore({ dir }));
    const paidKey = key();
    const paid = await checkout(input, null, paidKey);
    assert.notEqual(paid.order.orderNumber, original.order.orderNumber);
    await deleteRecord("orders", paid.order.id);
    if (dir) setDataStoreForTests(new FileDataStore({ dir }));
    const latest = await checkout({ ...input, discountCode: undefined }, null, key());
    assert.notEqual(latest.order.orderNumber, paid.order.orderNumber);
    assert.notEqual(latest.order.orderNumber, original.order.orderNumber);
    assert.deepEqual(await checkout(pending, null, pendingKey), original);
    assert.deepEqual(await checkout(input, null, paidKey), paid);
    assert.deepEqual(await counts(), [0, 1, 1, 1]);
  });
}

test("guest details never reach a new or existing account, and replay cannot undo a profile edit", async (t) => {
  const { input, product } = await fixture(t, 10);
  const purchase = { ...input, discountCode: undefined };
  const original = await checkout(purchase, null, key());
  const { user } = await signUp({ ...input.customer, password: "my-fixture-password" });
  assert.equal(await getOrderForShopper(original.order.orderNumber, user), null);
  const customer = () => getRecord("customers", user.customerId!);
  const before = await customer();
  const guestKey = key();
  await checkout(purchase, null, guestKey);
  assert.deepEqual(await customer(), before);
  await assert.rejects(checkout(purchase, user, guestKey), { code: "idempotency_conflict" });
  const id = key();
  const accepted = await checkout(purchase, user, id);
  assert.equal((await customer()).values.marketingOptIn, true);
  await updateAccount(user, { marketingOptIn: false });
  await updateSystemRecord("products", product.id, { price: 30 }, { live: true });
  assert.deepEqual(await checkout(purchase, user, id), accepted);
  const { values } = await customer();
  assert.equal(values.marketingOptIn, false);
  assert.equal(values.address, input.shipping.address);
  assert.equal(values.totalOrders, 1);
  assert.equal(values.lifetimeValue, accepted.order.total);
});

test("a member's demo receipt keeps its origin across restart, cancellation and provider changes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "simulation-member-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { input } = await fixture(t, 2, dir);
  const { user } = await signUp({ ...input.customer, password: "my-fixture-password" });
  const { order } = await checkout({ ...input, paymentMethod: "eft" }, user, key());
  assert.equal(order.simulated, true);
  const saved = await getRecord("orders", order.id);
  await saveRecord("orders", saved.id, { ...saved, values: { ...saved.values, status: "cancelled" } });
  const legacy = await createSystemRecord("orders", {
    orderNumber: "LEGACY", customerEmail: user.email, status: "paid", paymentStatus: "paid",
    currency: "USD", placedAt: "2025-01-01T00:00:00Z"
  });
  assert.equal((await getOrderForShopper("LEGACY", user))?.simulated, undefined);
  setDataStoreForTests(new FileDataStore({ dir }));
  process.env.PAYMENT_PROVIDER = "website";
  const detail = await getOrderForShopper(order.orderNumber, user);
  assert.equal(detail?.status, "cancelled");
  assert.equal(detail?.simulated, true);
  const history = await listOrdersForShopper(user);
  assert.deepEqual(history.map(({ id, simulated }) => [id, simulated]), [[order.id, true], [legacy.id, undefined]]);
  assert.equal(await getOrderForShopper(order.orderNumber, { ...user, customerId: "another" }), null);
});

test("an existing contact must receive an invitation before setting a password", async (t) => {
  const { input, identities } = await fixture(t);
  const { name, email } = input.customer;
  const profile = await createSystemRecord("customers", { name, email });
  const password = "activation-fixture-password";
  await assert.rejects(signUp({ name, email, password }), { code: "conflict" });
  await importPeople([{ name, email }]);
  const invited = await identities.findByEmail(email);
  assert.ok(invited);
  process.env.SHOP_OPEN_PASSWORDS = "true";
  await assert.rejects(signIn({ email, password }), { code: "unauthorized" });
  const wrongSite = signAccountLink(invited, "invite", "other/site", "fixture-secret");
  await assert.rejects(setPasswordFromLink(wrongSite.token, password), { code: "invalid_link" });
  const { token } = signAccountLink(invited, "invite", siteKey(), "fixture-secret");
  await setPasswordFromLink(token, password);
  await assert.rejects(setPasswordFromLink(token, password), { code: "invalid_link" });
  assert.equal((await signIn({ email, password })).user.customerId, profile.id);
});

test("database previews commit a private receipt with the real order columns and replay before catalogue reads", async (t) => {
  const { input, product } = await fixture(t);
  process.env.SUPABASE_URL = "https://simulation.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "fixture-only";
  setDataStoreForTests(new SupabaseDataStore());
  const id = key();
  let previous: { request_hash: string; receipt: object } | undefined;
  let reads = 0;
  let commits = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url);
    assert.equal(path.origin, "https://simulation.invalid");
    if (path.pathname.endsWith("/simulated_checkouts")) {
      assert.equal(path.searchParams.get("site_key"), `eq.${siteKey()}`);
      assert.match(path.searchParams.get("key_hash") ?? "", /^eq\.[a-f0-9]{64}$/);
      return Response.json(previous ? [previous] : []);
    }
    if (path.pathname.endsWith("/products")) {
      ++reads;
      return Response.json([{ id: product.id, ...product.values, publish_status: "draft", published_data: product.liveValues }],
        { headers: { "content-range": "0-0/1" } });
    }
    assert.equal(path.pathname, "/rest/v1/rpc/commit_simulated_checkout");
    ++commits;
    const body = JSON.parse(String(init.body));
    assert.equal(body.p_order.payment_status, "awaiting");
    assert.equal(body.p_order.shop_ownership_required, true);
    assert.equal(body.p_order.shop_customer_id, undefined);
    assert.equal(body.p_order.placed_at, body.p_receipt.placedAt);
    assert.equal(body.p_order.id, body.p_receipt.id);
    assert.equal(body.p_marketing_opt_in, null);
    assert.doesNotMatch(JSON.stringify(body.p_receipt), /example.test|Test Road|5550101/);
    previous = { request_hash: body.p_request_hash, receipt: body.p_receipt };
    return Response.json(body.p_receipt);
  });
  const purchase = { ...input, paymentMethod: "eft" as const, discountCode: undefined };
  const first = await checkout(purchase, null, id);
  assert.equal(first.order.simulated, true);
  assert.deepEqual(await checkout(purchase, null, id), first);
  assert.equal(reads, 1);
  assert.equal(commits, 1);
});

test("database history checks only authorized IDs against site receipts in bounded batches", async (t) => {
  await fixture(t);
  process.env.SUPABASE_URL = "https://simulation.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "fixture-only";
  setDataStoreForTests(new SupabaseDataStore());
  const owner = { id: "member", customerId: randomUUID(), name: "Member", email: "member@example.test", scope: "shop" as const };
  const orders = Array.from({ length: 102 }, (_, index) => ({
    id: randomUUID(), shop_customer_id: owner.customerId, order_number: `ORDER-${index}`, simulated: true
  }));
  const foreign = { ...orders[0], id: randomUUID(), shop_customer_id: randomUUID() };
  const receipts = [orders[0].id, orders[101].id];
  const batches: string[][] = [];
  let legacySchema = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url);
    assert.equal(path.origin, "https://simulation.invalid");
    if (path.pathname.endsWith("/rpc/shopper_orders")) return Response.json([...orders, foreign]);
    assert.equal(path.pathname, "/rest/v1/simulated_checkouts");
    assert.equal(path.searchParams.get("site_key"), `eq.${siteKey()}`);
    assert.equal(path.searchParams.get("select"), "order_id");
    const ids = path.searchParams.get("order_id")!.slice(4, -1).split(",");
    batches.push(ids);
    if (legacySchema) return Response.json({ code: "PGRST205", message: "Table missing" }, { status: 404 });
    return Response.json(receipts.filter((id) => ids.includes(id)).map((order_id) => ({ order_id })));
  });
  const history = await listOrdersForShopper(owner);
  assert.deepEqual(batches.map((ids) => ids.length), [100, 2]);
  assert.deepEqual(batches.flat(), orders.map(({ id }) => id));
  assert.deepEqual(history.filter(({ simulated }) => simulated).map(({ id }) => id), receipts);
  assert.equal("simulated" in history[1], false);
  assert.equal((await getOrderForShopper("ORDER-101", owner))?.simulated, true);
  assert.deepEqual(batches.at(-1), [orders[101].id]);
  legacySchema = true;
  assert.equal((await getOrderForShopper("ORDER-101", owner))?.simulated, undefined);
});

test("the admit check stops a new demo order before it is made, and never a retry", async (t) => {
  const { input, counts } = await fixture(t);
  const refuse = async () => { throw new ApiError(429, "rate_limited", "Too many discount code checks."); };
  const id = key();
  await assert.rejects(checkout(input, null, id, refuse), { code: "rate_limited" });
  assert.deepEqual(await counts(), [2, 3, 0, 0]);
  const first = await checkout(input, null, id, async () => {});
  assert.deepEqual(await checkout(input, null, id, refuse), first);
  assert.deepEqual(await counts(), [0, 1, 1, 1]);
});
