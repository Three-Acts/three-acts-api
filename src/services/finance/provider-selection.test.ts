import assert from "node:assert/strict";
import test from "node:test";
import { hostedPaymentOptions } from "./checkout.js";
import { withWorkspace } from "../workspaces.js";
import { hostedProviders } from "./registry.js";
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
  assert.throws(() => getPaymentProvider(), { status: 503, code: "payment_unconfigured" });
});

test("live sites reject test credentials and incomplete webhook configuration before accepting checkout", (t) => {
  const before = process.env;
  process.env = { ...before, NODE_ENV: "production", VERCEL_ENV: "production" };
  t.after(() => { process.env = before; });
  const settings: Record<string, string> = { STRIPE_SECRET_KEY: "sk_test_fixture" };
  const resolve = () => hostedProviders.resolve("stripe", (key) => settings[key]);
  assert.throws(resolve, { code: "payment_provider_unconfigured" });
  settings.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
  assert.throws(resolve, { code: "payment_mode_invalid" });
  settings.PAYMENT_MODE = "demo";
  assert.throws(resolve, { code: "payment_mode_invalid" });
  process.env.VERCEL_ENV = "preview";
  assert.equal(resolve().mode, "demo");
  process.env.VERCEL_ENV = "production";
  settings.STRIPE_SECRET_KEY = "sk_live_fixture";
  assert.throws(resolve, { code: "payment_mode_invalid" });
  settings.PAYMENT_MODE = "live";
  assert.deepEqual(resolve().methods, ["card"]);
  assert.equal(resolve().acceptsAmount("zar", 50), true);
  assert.equal(resolve().acceptsAmount("zar", 49), false);
  assert.equal(resolve().acceptsAmount("jpy", 500), false);
});

test("quote capabilities are isolated by site, validated for the cart and contain no secret fields", async (t) => {
  const before = process.env;
  process.env = {
    NODE_ENV: "production",
    CMS_WORKSPACES: JSON.stringify([{ slug: "fixture", name: "Test", members: [], sites: [
      { name: "Main", slug: "main", siteUrl: "https://main.example.test" },
      { name: "Sibling", slug: "sibling", siteUrl: "https://other.example.test" }
    ] }]),
    WORKSPACE_FIXTURE_SUPABASE_URL: "https://database.example.test",
    WORKSPACE_FIXTURE_SUPABASE_SERVICE_ROLE_KEY: "database-fixture",
    WORKSPACE_FIXTURE_PAYMENT_PROVIDER: "stripe",
    WORKSPACE_FIXTURE_STRIPE_SECRET_KEY: "sk_live_fixture",
    WORKSPACE_FIXTURE_STRIPE_WEBHOOK_SECRET: "whsec_fixture",
    WORKSPACE_FIXTURE__SITE_SIBLING_SUPABASE_URL: "https://other-database.example.test",
    WORKSPACE_FIXTURE__SITE_SIBLING_SUPABASE_SERVICE_ROLE_KEY: "other-database-fixture"
  };
  t.after(() => { process.env = before; });
  const quote = async (site: string, amount = 2) => withWorkspace({ headers: { "x-workspace": "fixture", "x-site": site } }, true,
    () => hostedPaymentOptions("ZAR", amount));
  assert.deepEqual(await quote("main"), { mode: "hosted", provider: "stripe", methods: ["card"] });
  await assert.rejects(quote("main", 0.49), { code: "invalid_payment_amount" });
  await assert.rejects(quote("sibling"), { code: "payment_unconfigured" });
  process.env.WORKSPACE_FIXTURE__SITE_SIBLING_PAYMENT_PROVIDER = "mock";
  await assert.rejects(quote("sibling"), { code: "payment_unconfigured" });
  process.env.WORKSPACE_FIXTURE_PAYMENT_METHODS = "eft";
  await assert.rejects(quote("main"), { code: "payment_methods_invalid" });
  delete process.env.WORKSPACE_FIXTURE_PAYMENT_METHODS;
  process.env.WORKSPACE_FIXTURE_PAYMENT_RETURN_ORIGIN = "https://main.example.test/path";
  await assert.rejects(quote("main"), { code: "payment_return_unconfigured" });
});
