import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import readiness from "./readiness.js";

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
