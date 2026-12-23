import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { paymentStore, type NewAttempt } from "./store.js";

const cartChanges = [
  "The published catalogue changed. Review the cart and try again.",
  "An item is no longer available for preorder.",
  "An item no longer has enough stock for this order.",
  "The discount changed or is no longer available.",
  "The selected product changed. Review your cart and choose again."
];
const paymentConflicts = [
  "This checkout key cannot be reused for another request.",
  "The shopper account changed. Sign in again."
];

// PostgREST passes these messages verbatim. Only a rejected reservation can
// safely discard the payment marker, so review every new or changed conflict.
test("the payment store cases cover the current reservation SQL and edition trigger", async () => {
  const directory = new URL("../../../schema/migrations/", import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  const migrations = await Promise.all(files.map((name) => readFile(new URL(name, directory), "utf8")));
  const definitions = new Map<string, string>();
  for (const sql of migrations) {
    const functions = /^create (?:or replace )?function public\.(finance_reserve_checkout|finance_check_product_selection)\([\s\S]*?^\$\$;/gim;
    for (const match of sql.matchAll(functions)) definitions.set(match[1], match[0]);
  }
  assert.equal(definitions.size, 2);
  const messages = [...definitions.values()].flatMap((body) =>
    Array.from(body.matchAll(/raise sqlstate 'PT409' using message\s*=\s*'([^']+)'/gi), (match) => match[1])
  );
  assert.deepEqual(messages.sort(), [...cartChanges, ...paymentConflicts].sort());
});

test("only a rejected catalogue, edition, stock or discount reservation is safe to reprice", async (t) => {
  const original = process.env;
  process.env = { SUPABASE_URL: "https://database.example.test", SUPABASE_SERVICE_ROLE_KEY: "fixture" };
  t.after(() => { process.env = original; });
  let message = "";
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "PT409", message }, { status: 409 }));
  const store = paymentStore();
  const reserve = () => store.reserve({} as NewAttempt);
  for (message of cartChanges) {
    await assert.rejects(reserve(), { status: 409, code: "cart_changed" });
  }
  const session = {
    siteKey: "fixture/main", attemptId: "attempt", reference: "ref",
    amountMinor: 500, currency: "usd", status: "paid" as const
  };
  await assert.rejects(store.recordSession(session, "fixture"), { code: "payment_conflict" });
  await assert.rejects(store.settle(session, "fixture"), { code: "payment_conflict" });
  for (message of [...paymentConflicts, "Unknown conflict"]) {
    await assert.rejects(reserve(), { code: "payment_conflict" });
  }
});

test("a shopper at the unfinished payment limit is told what to do", async (t) => {
  const original = process.env;
  process.env = { SUPABASE_URL: "https://database.example.test", SUPABASE_SERVICE_ROLE_KEY: "fixture" };
  t.after(() => { process.env = original; });
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "PT429", message: "limit" }, { status: 429 }));
  await assert.rejects(paymentStore().reserve({} as NewAttempt), {
    status: 429, code: "checkout_attempt_limit",
    message: "You have three unfinished payments. Finish one of them, or try again in an hour."
  });
});
