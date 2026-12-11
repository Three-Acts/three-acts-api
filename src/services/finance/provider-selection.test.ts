import assert from "node:assert/strict";
import test from "node:test";
import { getPaymentProvider } from "../shop/payments.js";

test("hosted payment never defaults to an implicit simulated charge", (t) => {
  const values = { NODE_ENV: process.env.NODE_ENV, VERCEL: process.env.VERCEL, VERCEL_ENV: process.env.VERCEL_ENV, PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER };
  t.after(() => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.PAYMENT_PROVIDER;
  process.env.NODE_ENV = "test";
  assert.equal(getPaymentProvider().name, "mock");
  process.env.NODE_ENV = "production";
  assert.throws(() => getPaymentProvider(), { status: 503, code: "payment_unconfigured" });
  process.env.PAYMENT_PROVIDER = "mock";
  assert.equal(getPaymentProvider().name, "mock");
});
