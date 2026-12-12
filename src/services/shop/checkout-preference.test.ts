import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createClient } from "@supabase/supabase-js";
import type { AuthUser } from "../../domains/auth/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { getAccount, updateAccount } from "../auth/service.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { createSystemRecord, updateSystemRecord } from "../cms/service.js";
import { SupabaseDataStore } from "../cms/supabase-store.js";
import { listLiveProducts } from "./catalogue.js";
import { checkout, prepareHostedCheckout, validateCheckout } from "./checkout.js";
import { checkoutPreference } from "./checkout-preference.js";

const member: AuthUser = {
  scope: "shop", id: "customer:member", customerId: "member", email: "member@example.test", name: "Member"
};
const request = {
  lines: [{ slug: "fixture", quantity: 1 }],
  customer: { email: member.email, name: member.name },
  shipping: { name: member.name, address: "1 Main", city: "Cape Town", country: "ZA", postalCode: "8001", method: "domestic" },
  paymentMethod: "card"
};

async function fixture(t: TestContext) {
  const store = new MemoryDataStore(cloneSeedCollections);
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  await createSystemRecord("customers", { ...request.customer, marketingOptIn: false }, "not_published", member.customerId);
  return store;
}

test("checkout accepts only an explicit boolean choice from a member", () => {
  for (const marketingOptIn of [false, true]) {
    const edited = validateCheckout({ ...request, marketingOptIn, marketingOptInChanged: true });
    assert.deepEqual(checkoutPreference(edited, member), { marketingOptIn });
    assert.deepEqual(checkoutPreference(edited, null), {});
    assert.deepEqual(checkoutPreference(edited, { ...member, customerId: undefined }), {});
    assert.deepEqual(checkoutPreference(edited, { ...member, scope: "cms" }), {});
    assert.deepEqual(checkoutPreference(validateCheckout({ ...request, marketingOptIn }), member), {});
    assert.deepEqual(checkoutPreference(validateCheckout({ ...request, marketingOptIn, marketingOptInChanged: false }), member), {});
  }
  for (const invalid of [{ marketingOptInChanged: "true" }, { marketingOptInChanged: true }, { marketingOptInChanged: true, marketingOptIn: "false" }]) {
    assert.throws(() => validateCheckout({ ...request, ...invalid }), { code: "validation_error" });
  }
});

test("hosted snapshots bind intent to the session owner and discard guest input", async (t) => {
  await fixture(t);
  const previous = process.env.PAYMENT_RETURN_ORIGIN;
  process.env.PAYMENT_RETURN_ORIGIN = "https://shop.example.test";
  t.after(() => {
    if (previous === undefined) delete process.env.PAYMENT_RETURN_ORIGIN;
    else process.env.PAYMENT_RETURN_ORIGIN = previous;
  });
  const product = (await listLiveProducts()).find((item) => item.inventory > 4 && item.availability === "in_stock");
  assert.ok(product);
  const input = { ...request, lines: [{ slug: product.slug, quantity: 1 }] };
  for (const marketingOptIn of [false, true]) {
    const edited = validateCheckout({ ...input, marketingOptIn, marketingOptInChanged: true });
    const plan = await prepareHostedCheckout(edited, member, "member");
    assert.equal(plan.snapshot.order.shop_customer_id, member.customerId);
    assert.deepEqual(plan.snapshot.customer, { updateProfile: true, marketingOptIn, marketingOptInChanged: true });
    const guest = await prepareHostedCheckout(edited, null, "guest");
    assert.equal(guest.snapshot.order.shop_customer_id, undefined);
    assert.deepEqual(guest.snapshot.customer, { updateProfile: false, marketingOptIn: false });
  }
  const untouched = await prepareHostedCheckout(validateCheckout(input), member, "untouched");
  assert.equal(untouched.snapshot.customer.marketingOptInChanged, undefined);
});

test("a repeat buyer can opt in and out. Guests and old checkout defaults leave the member unchanged", async (t) => {
  await fixture(t);
  const product = (await listLiveProducts()).find((item) => item.inventory > 5 && item.availability === "in_stock");
  assert.ok(product);
  const input = { ...request, lines: [{ slug: product.slug, quantity: 1 }] };
  const preference = async () => (await getAccount(member)).customer.marketingOptIn;
  await checkout(validateCheckout({ ...input, marketingOptIn: true, marketingOptInChanged: true }), member);
  assert.equal(await preference(), true);
  await checkout(validateCheckout({ ...input, marketingOptIn: false }), member);
  await checkout(validateCheckout(input), member);
  await checkout(validateCheckout({ ...input, marketingOptIn: false, marketingOptInChanged: true }), null);
  assert.equal(await preference(), true);
  await checkout(validateCheckout({ ...input, marketingOptIn: false, marketingOptInChanged: true }), member);
  assert.equal(await preference(), false);
});

function optInBeforeNextWrite(store: MemoryDataStore) {
  const write = store.updateRecord.bind(store);
  store.updateRecord = async (...args) => {
    store.updateRecord = write;
    await updateSystemRecord("customers", member.customerId!, { marketingOptIn: true });
    return write(...args);
  };
}

test("a phone-only save racing checkout keeps the new preference, even in the same millisecond", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T11:00:00Z") });
  optInBeforeNextWrite(await fixture(t));
  const { customer } = await updateAccount(member, { phone: "5551234" });
  assert.equal(customer.marketingOptIn, true);
  assert.equal(customer.phone, "5551234");
  await assert.rejects(updateAccount(member, { marketingOptIn: "false" as unknown as boolean }), { code: "validation" });
  assert.equal((await getAccount(member)).customer.marketingOptIn, true);
});

test("an older in-flight save cannot silently overwrite a conflicting email choice", async (t) => {
  optInBeforeNextWrite(await fixture(t));
  await assert.rejects(updateAccount(member, { marketingOptIn: false }), { code: "conflict" });
  assert.equal((await getAccount(member)).customer.marketingOptIn, true);
});

test("Supabase revalidates the original Profile read when a checkout commits before the update", async (t) => {
  const checkoutRevision = "2026-12-12T11:00:00.001234Z";
  const row = {
    id: member.customerId, name: member.name, email: member.email, marketing_opt_in: false,
    phone: "", updated_at: "2026-12-12T11:00:00.001123Z", created_at: "2026-12-11T15:00:00Z"
  };
  let reads = 0;
  const writes: string[] = [];
  const client = createClient("https://cms-provider.invalid", "fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "PATCH") {
        writes.push(url.searchParams.get("updated_at") ?? "");
        Object.assign(row, JSON.parse(String(init.body)));
      } else if (url.searchParams.has("id") && ++reads === 2) {
        row.updated_at = checkoutRevision;
        row.marketing_opt_in = true;
      }
      const single = new Headers(init?.headers).get("accept")?.includes("object");
      return Response.json(single ? row : [row], { headers: { "content-range": "0-0/1" } });
    } }
  });
  setDataStoreForTests(new SupabaseDataStore(() => client));
  t.after(() => setDataStoreForTests(undefined));
  const { customer } = await updateAccount(member, { phone: "5551234" });
  assert.deepEqual(writes, [`eq.${checkoutRevision}`]);
  assert.equal(customer.phone, "5551234");
  assert.equal(customer.marketingOptIn, true);
});
