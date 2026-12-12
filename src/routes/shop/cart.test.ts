import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { CartSnapshot, SavedCartResponse } from "../../contracts/commerce/api-contract.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryIdentityStore, setIdentityStoreForTests } from "../../services/auth/identity-store.js";
import { issueSession } from "../../services/auth/sessions.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { updateSystemRecord } from "../../services/cms/service.js";
import type { ApiResponse } from "../../services/http.js";
import { listLiveProducts } from "../../services/shop/catalogue.js";
import { memberCart } from "../../services/shop/saved-cart.js";
import { withWorkspace } from "../../services/workspaces.js";
import cart from "./cart.js";

async function request(bearer?: string, body?: unknown, expected = 200, scope: Record<string, string> = {}) {
  let status: number | undefined;
  let result: ApiResponse<SavedCartResponse> | undefined;
  await cart({
    method: body ? "POST" : "GET", body, headers: { ...scope, ...(bearer && { authorization: `Bearer ${bearer}` }) }
  } as unknown as VercelRequest, {
    setHeader() {},
    status(code: number) { status = code; return this; },
    json(value: ApiResponse<SavedCartResponse>) { result = value; }
  } as unknown as VercelResponse);
  assert.equal(status, expected, JSON.stringify(result));
  if (expected === 200) assert.ok(result?.ok);
  return result?.ok ? result.data : undefined;
}

test("private member carts require consent, check live stock, preserve revisions and replay a lost acknowledgement", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cart-test-"));
  const identities = new MemoryIdentityStore();
  setIdentityStoreForTests(identities);
  setDataStoreForTests(new MemoryDataStore(async () => cloneSeedCollections()));
  const original = process.env;
  process.env = { NODE_ENV: "test", CMS_DATA_DIR: dir };
  t.after(async () => {
    process.env = original;
    setDataStoreForTests(undefined);
    setIdentityStoreForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  });

  await request(undefined, undefined, 404);
  process.env.SHOP_SAVED_CART = "true";
  await request(undefined, undefined, 401);
  async function customer(customerId: string) {
    const email = customerId + "@example.com";
    const identity = await identities.create({ email, customerId, passwordHash: "fixture" });
    return issueSession({ id: "customer:" + customerId, customerId, email, name: customerId, scope: "shop",
      sessionVersion: identity.sessionVersion }).token;
  }
  const a = await customer("first");
  const b = await customer("second");
  const product = (await listLiveProducts()).find((p) => p.inventory > 2 && p.inventory <= 99 && p.availability === "low_stock");
  assert.ok(product);
  const { slug } = product;
  function snapshot(quantity: number, id: string, discountCode?: string): CartSnapshot {
    return { cart: { lines: [{ slug, quantity }], updatedAt: new Date().toISOString(), discountCode }, lineRevisions: { [slug]: id } };
  }
  const save = { action: "save", revision: 0, snapshot: snapshot(1, "member", "NOTREAL"), customerId: "second" };
  await request(a, { ...save, snapshot: snapshot(0, "bad") }, 400);
  await request(a, save);
  await request(a, save, 409);
  assert.equal((await request(b))?.saved.cart.lines.length, 0);
  assert.equal((await request(a))?.saved.lineRevisions[slug], "member");

  const guest = snapshot(product.inventory, "device", "welcome10");
  const wrongOption = snapshot(1, "wrong-option");
  wrongOption.cart.lines[0] = { slug, quantity: 1, sku: "another", productId: product.id };
  const mismatch = (await request(a, { action: "preview", guest: wrongOption }))?.preview;
  assert.match(mismatch?.blocked ?? "", /option changed/);
  await request(a, { action: "combine", guest: wrongOption, previewId: mismatch?.id }, 409);
  const first = await request(a, { action: "preview", guest });
  assert.equal(first?.preview?.items[0].combined, product.inventory);
  assert.deepEqual(first?.preview?.omittedCodes, ["NOTREAL"]);
  assert.equal(first?.preview?.discountCode, "WELCOME10");
  assert.equal((await request(a))?.saved.revision, 1, "preview does not mutate");
  await updateSystemRecord("products", product.id, { inventory: 2 }, { live: true });
  await request(a, { action: "combine", guest, previewId: first?.preview?.id }, 409);
  const preview = (await request(a, { action: "preview", guest }))?.preview;
  assert.equal(preview?.items[0].combined, 2);
  const combine = { action: "combine", guest, previewId: preview?.id };
  const result = await request(a, combine);
  assert.equal(result?.combined, true);
  assert.equal(result?.saved.cart.lines[0].quantity, 2);
  assert.notEqual(result?.saved.lineRevisions[slug], "member");
  assert.deepEqual(await request(a, combine), result);
  await request(a, { ...save, revision: 2 });
  assert.equal((await request(a, { action: "preview", guest }))?.combined, true);
  assert.equal((await request(a, combine))?.saved.revision, 3);
  const other = snapshot(1, "other", "another");
  const races = await Promise.allSettled([memberCart("first", { ...save, revision: 3 }), memberCart("first", { ...save, snapshot: other, revision: 3 })]);
  assert.equal(races.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(races.find((r) => r.status === "rejected")?.reason.code, "cart_changed");
  assert.equal((await request(a))?.saved.revision, 4);
  await updateSystemRecord("products", product.id, { inventory: 0, availability: "preorder" }, { live: true });
  const preorder = (await request(a, { action: "preview", guest: snapshot(98, "preorder") }))?.preview;
  assert.equal(preorder?.items[0].combined, 99);
  const identity = await identities.findByEmail("first@example.com");
  await identities.update(identity!.id, { disabledAt: new Date().toISOString() });
  await request(a, undefined, 401);
});

test("same customer ID on two sites cannot see the other site's cart or reuse its session", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cart-sites-"));
  const identities = new MemoryIdentityStore();
  setIdentityStoreForTests(identities);
  const original = process.env;
  process.env = {
    NODE_ENV: "test", CMS_DATA_DIR: dir,
    CMS_WORKSPACES: JSON.stringify([{ slug: "studio", name: "Studio", members: ["editor@example.test"],
      sites: [{ slug: "main", name: "Main" }, { slug: "shop", name: "Shop" }] }]),
    WORKSPACE_STUDIO_SHOP_SAVED_CART: "true",
    WORKSPACE_STUDIO__SITE_SHOP_SHOP_SAVED_CART: "true"
  };
  t.after(async () => {
    process.env = original;
    setIdentityStoreForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  });
  const { customerId, email, sessionVersion } = await identities.create({
    customerId: "same", email: "buyer@example.test", passwordHash: "fixture"
  });
  const scope = (site: string) => ({ "x-workspace": "studio", "x-site": site });
  const token = (site: string) => withWorkspace({ headers: scope(site) }, true, () => issueSession({
    id: "customer:same", customerId, email, sessionVersion, name: "Member", scope: "shop"
  }).token);
  const a = await token("main"), b = await token("shop");
  const snapshot = { cart: { lines: [{ slug: "a", quantity: 1 }], updatedAt: new Date().toISOString() }, lineRevisions: { a: "abc" } };
  await request(a, { action: "save", revision: 0, snapshot }, 200, scope("main"));
  await request(a, undefined, 401, scope("shop"));
  assert.deepEqual((await request(b, undefined, 200, scope("shop")))?.saved.cart.lines, []);
  assert.deepEqual((await request(a, undefined, 200, scope("main")))?.saved.cart.lines, snapshot.cart.lines);
});
