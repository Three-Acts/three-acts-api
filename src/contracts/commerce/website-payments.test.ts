import assert from "node:assert/strict";
import { test } from "node:test";
import { signPaymentMessage, verifyPaymentMessage, type PaymentMessage } from "./website-payments.js";

const secret = "0123456789abcdef0123456789abcdef";
const now = Date.parse("2026-12-22T12:00:00Z");
const message: PaymentMessage = { kind: "api", path: "/api/payments/start", site: "cedar/main", body: '{"amountMinor":1000}' };

test("a payment message verifies only as it was signed", async () => {
  const signature = await signPaymentMessage(secret, message, now);
  assert.equal(await verifyPaymentMessage(secret, message, signature, now + 299_000), true);
  const changed: PaymentMessage[] = [
    { ...message, kind: "website" }, { ...message, path: "/api/payments/find" },
    { ...message, site: "cedar/shop" }, { ...message, body: '{"amountMinor":1}' }
  ];
  for (const other of changed) assert.equal(await verifyPaymentMessage(secret, other, signature, now), false);
  assert.equal(await verifyPaymentMessage(secret.toUpperCase(), message, signature, now), false);
  assert.equal(await verifyPaymentMessage(secret, message, signature, now + 301_000), false);
  assert.equal(await verifyPaymentMessage(secret, message, signature, now - 301_000), false);
  for (const invalid of [undefined, null, "", "t=1", signature.toUpperCase(), `${signature},v1=${"0".repeat(64)}`]) {
    assert.equal(await verifyPaymentMessage(secret, message, invalid, now), false);
  }
});

test("a reply belongs to one request and one status", async () => {
  const request = await signPaymentMessage(secret, message, now);
  const reply: PaymentMessage = { kind: "reply", request, status: 200, site: "cedar/main", body: "{}" };
  const signature = await signPaymentMessage(secret, reply, now);
  assert.equal(await verifyPaymentMessage(secret, reply, signature, now), true);
  assert.equal(await verifyPaymentMessage(secret, { ...reply, status: 503 }, signature, now), false);
  const other = await signPaymentMessage(secret, { ...message, body: "{}" }, now);
  assert.equal(await verifyPaymentMessage(secret, { ...reply, request: other }, signature, now), false);
});

test("a short secret is refused", async () => {
  await assert.rejects(signPaymentMessage("short", message, now), /at least 32/);
});
