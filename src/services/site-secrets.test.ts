import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { SiteConfig } from "../domains/agency/index.js";
import { openSecret, sealSecret, secretsEnabled } from "./site-secrets.js";
import { siteEnv } from "./workspaces.js";

const KEY = "fixture-root-key-of-at-least-32-characters";
const SITE = "cedar-house/shop";
const NAME = "STRIPE_SECRET_KEY";
const VALUE = "sk_test_plaintext_fixture";

function useEnv(t: TestContext, values: Record<string, string | undefined>) {
  const before = process.env;
  process.env = { ...before, SOURCE_SECRETS_KEY: KEY, ...values };
  t.after(() => { process.env = before; });
}

const unreadable = (error: unknown) => {
  assert.ok(error instanceof Error);
  assert.equal((error as Error & { code?: string }).code, "secret_unreadable");
  assert.equal(JSON.stringify([error.message, error.cause, error.stack]).includes(VALUE), false);
  return true;
};

test("credentials are sealed with a fresh IV and open only for the same site and name", (t) => {
  useEnv(t, {});
  const sealed = sealSecret(SITE, NAME, VALUE);
  assert.equal(sealed.includes(VALUE), false);
  assert.notEqual(sealSecret(SITE, NAME, VALUE), sealed);
  assert.equal(openSecret(SITE, NAME, sealed), VALUE);
  assert.throws(() => openSecret("cedar-house/main", NAME, sealed), unreadable);
  assert.throws(() => openSecret(SITE, "STRIPE_WEBHOOK_SECRET", sealed), unreadable);
});

test("any changed byte, a truncated value and another root key are refused", (t) => {
  useEnv(t, {});
  const sealed = sealSecret(SITE, NAME, VALUE);
  const bytes = Buffer.from(sealed.split(".")[1], "base64url");
  for (let index = 0; index < bytes.length; index++) {
    const changed = Buffer.from(bytes);
    changed[index] ^= 1;
    assert.throws(() => openSecret(SITE, NAME, `v1.${changed.toString("base64url")}`), unreadable);
  }
  for (const value of ["", "v1", "v1.", "v2." + sealed.slice(3), sealed + ".x", `v1.${bytes.subarray(0, 20).toString("base64url")}`]) {
    assert.throws(() => openSecret(SITE, NAME, value), unreadable);
  }
  process.env.SOURCE_SECRETS_KEY = "another-root-key-of-at-least-32-characters";
  assert.throws(() => openSecret(SITE, NAME, sealed), unreadable);
});

test("a missing or short root key refuses new credentials with a clear message", (t) => {
  useEnv(t, {});
  const sealed = sealSecret(SITE, NAME, VALUE);
  for (const key of [undefined, "short"]) {
    if (key === undefined) delete process.env.SOURCE_SECRETS_KEY;
    else process.env.SOURCE_SECRETS_KEY = key;
    assert.equal(secretsEnabled(), false);
    assert.throws(() => sealSecret(SITE, NAME, VALUE), { code: "secrets_unconfigured", message: /SOURCE_SECRETS_KEY/ });
    assert.throws(() => openSecret(SITE, NAME, sealed), unreadable);
  }
});

test("stored settings answer before the environment, one whole section at a time", (t) => {
  const prefix = "WORKSPACE_CEDAR_HOUSE__SITE_SHOP_";
  useEnv(t, {
    [prefix + "PAYMENT_PROVIDER"]: "mock", [prefix + "PAYMENT_MODE"]: "live", [prefix + "PAYMENT_METHODS"]: "eft",
    [prefix + "PAYMENT_REFUNDS"]: "true", [prefix + NAME]: "sk_live_environment", [prefix + "STRIPE_WEBHOOK_SECRET"]: "whsec_environment",
    [prefix + "EMAIL_REPLY_TO"]: "environment@example.test", [prefix + "PAYMENT_RETURN_ORIGIN"]: "https://shop.example.test"
  });
  const read = (config: SiteConfig | undefined, name: string) => siteEnv("cedar-house", { slug: "shop", config }, name);
  for (const config of [undefined, { version: 3 }]) {
    assert.equal(read(config, "PAYMENT_PROVIDER"), "mock");
    assert.equal(read(config, NAME), "sk_live_environment");
    assert.equal(read(config, "PAYMENT_REFUNDS"), "true");
  }
  const config: SiteConfig = {
    version: 1,
    payments: { provider: "stripe", mode: "test", methods: ["card"] },
    email: { from: "shop@example.test" },
    secrets: { [NAME]: { cipher: sealSecret(SITE, NAME, VALUE), updatedAt: "2026-12-22T08:00:00.000Z" } }
  };
  assert.equal(read(config, "PAYMENT_PROVIDER"), "stripe");
  assert.equal(read(config, "PAYMENT_MODE"), "demo");
  assert.equal(read(config, "PAYMENT_METHODS"), "card");
  assert.equal(read(config, "PAYMENT_REFUNDS"), undefined);
  assert.equal(read(config, "EMAIL_REPLY_TO"), undefined);
  assert.equal(read(config, NAME), VALUE);
  assert.equal(read(config, "STRIPE_WEBHOOK_SECRET"), "whsec_environment");
  assert.equal(read(config, "PAYMENT_RETURN_ORIGIN"), "https://shop.example.test");
  assert.equal(read(config, "constructor"), undefined);
  // An unreadable credential never falls back to another account in the environment.
  process.env.SOURCE_SECRETS_KEY = "another-root-key-of-at-least-32-characters";
  assert.throws(() => read(config, NAME), unreadable);
});
