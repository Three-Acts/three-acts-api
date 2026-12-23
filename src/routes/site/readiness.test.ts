import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import readiness from "./readiness.js";
import { siteCollectionRegistry } from "../../services/cms/site-registry.js";

test("readiness identifies the payment setup check without disclosing provider diagnostics", async (t) => {
  const before = process.env;
  process.env = { NODE_ENV: "test", AUTH_SECRET: "fixture", PAYMENT_PROVIDER: "unknown-fixture" };
  t.after(() => { process.env = before; });
  let status: number | undefined;
  let result: unknown;
  await readiness({ method: "GET", headers: {}, query: {} } as unknown as VercelRequest, {
    setHeader() {},
    status(code: number) { status = code; return this; },
    json(body: unknown) { result = body; }
  } as unknown as VercelResponse);
  assert.equal(status, 503);
  assert.deepEqual(result, {
    ok: false, error: { code: "site_unavailable", message: "Site dependencies are not ready.", details: { check: "payment" } }
  });
});

test("a broken collection setup is logged with its cause and the site isn't ready", async (t) => {
  const before = process.env;
  process.env = { NODE_ENV: "test", AUTH_SECRET: "fixture", PLATFORM_FEATURES: "auth",
    CMS_EDITORIAL_COLLECTIONS: '[{"id":"Bad Id","label":"Bad","fields":[]}]' };
  t.after(() => { process.env = before; });
  const logged = t.mock.method(console, "error", () => {});
  assert.throws(() => siteCollectionRegistry(), { code: "collections_unconfigured" });
  let status: number | undefined;
  await readiness({ method: "GET", headers: {}, query: {} } as unknown as VercelRequest, {
    setHeader() {},
    status(code: number) { status = code; return this; },
    json() {}
  } as unknown as VercelResponse);
  assert.equal(status, 503);
  const lines = logged.mock.calls.map((call) => call.arguments.join(" ")).filter((line) => line.startsWith("[collections]"));
  assert.equal(lines.length, 1, "once, not on every request");
  assert.match(lines[0], /^\[collections\] CMS_EDITORIAL_COLLECTIONS: \S.+/);
  // A second broken setting on the same server doesn't make the first one repeat.
  const broken = process.env.CMS_EDITORIAL_COLLECTIONS;
  for (const input of ["{", broken, "{", broken]) {
    process.env.CMS_EDITORIAL_COLLECTIONS = input;
    assert.throws(() => siteCollectionRegistry(), { code: "collections_unconfigured" });
  }
  assert.equal(logged.mock.calls.filter((call) => String(call.arguments[0]).startsWith("[collections]")).length, 2);
});
