import assert from "node:assert/strict";
import test from "node:test";
import { paymentStore, type NewAttempt } from "./store.js";

test("only a rejected catalogue, edition, stock or discount reservation is safe to reprice", async (t) => {
  const original = process.env;
  process.env = { SUPABASE_URL: "https://database.example.test", SUPABASE_SERVICE_ROLE_KEY: "fixture" };
  t.after(() => { process.env = original; });
  let message = "";
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "PT409", message }, { status: 409 }));
  const store = paymentStore();
  const reserve = () => store.reserve({} as NewAttempt);
  for (message of [
    "The published catalogue changed. Review the cart and try again.",
    "An item is no longer available for preorder.",
    "An item no longer has enough stock for this order.",
    "The discount changed or is no longer available.",
    "The selected product changed. Review your cart and choose again."
  ]) {
    await assert.rejects(reserve(), { status: 409, code: "cart_changed" });
  }
  const session = {
    siteKey: "fixture/main", attemptId: "attempt", reference: "ref",
    amountMinor: 500, currency: "usd", status: "paid" as const
  };
  await assert.rejects(store.recordSession(session, "fixture"), { code: "payment_conflict" });
  await assert.rejects(store.settle(session, "fixture"), { code: "payment_conflict" });
  for (message of [
    "This checkout key cannot be reused for another request.",
    "The shopper account changed. Sign in again.",
    "Unknown conflict"
  ]) {
    await assert.rejects(reserve(), { code: "payment_conflict" });
  }
});
