import assert from "node:assert/strict";
import test from "node:test";
import { MAX_CART_LINES, MAX_CART_QUANTITY } from "../../contracts/commerce/models.js";
import { quote, validateCheckout } from "./checkout.js";

test("checkout and quotes enforce the shared basket limits independently", async () => {
  const lines = Array.from({ length: MAX_CART_LINES }, (_, i) => ({ slug: "product-" + i, quantity: 1 }));
  lines[0].quantity = MAX_CART_QUANTITY;
  const request = {
    lines, customer: { name: "Test", email: "test@example.com" },
    shipping: { name: "Test", address: "Lane", city: "Town", postalCode: "123", country: "ZA", method: "domestic" },
    paymentMethod: "card"
  };
  assert.deepEqual(validateCheckout(request).lines, lines);
  lines.push({ slug: "extra", quantity: 1 });
  assert.throws(() => validateCheckout(request), /at most 50 lines/);
  await assert.rejects(quote({ lines }), /at most 50 lines/);
  lines.pop();
  lines[0].quantity++;
  assert.throws(() => validateCheckout(request), /between 1 and 99/);
  await assert.rejects(quote({ lines }), /between 1 and 99/);
});

test("checkout bounds typed text and refuses what the database can't store", () => {
  const address = { name: "Test", address: "Lane", city: "Town", postalCode: "123", country: "ZA" };
  const base = { lines: [{ slug: "product", quantity: 1 }], paymentMethod: "card" };
  const build = (customer: object = {}, shipping: object = {}, extra: object = {}) => ({
    ...base, customer: { name: "Test", email: "test@example.com", ...customer },
    shipping: { ...address, method: "domestic", ...shipping }, ...extra
  });
  // Real addresses run over lines and carry accents and emoji.
  const real = { address: "Unit 4\r\n\tCnr Long & Kloof, Zoë’s Gebou 🏠", city: "Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch" };
  const accepted = validateCheckout(build({ name: "n".repeat(200), phone: "+27 (0)82 123-4567 ext. 1234" }, real, { notes: "x".repeat(5000) }));
  assert.equal(accepted.shipping.address, real.address);
  assert.equal(accepted.notes?.length, 5000);

  // Text pasted from office documents and PDFs carries controls the database stores.
  const pasted = "O\u0092Brien\u000B\u000C\u0002";
  const kept = validateCheckout(build({ name: pasted, phone: "1\u0092" }, { name: pasted, address: pasted }, { notes: pasted }));
  assert.deepEqual([kept.customer.name, kept.shipping.address, kept.notes], [pasted, pasted, pasted]);

  // Deployed websites mark a field named by the first word of a validation error.
  const email = "a".repeat(250) + "@example.com";
  for (const [input, field] of [
    [build({ name: "n".repeat(201) }), "customer.name"], [build({ name: "A\u0000B" }), "customer.name"],
    [build({ email }), "customer.email"], [build({ email: "a\u0000@example.com" }), "customer.email"],
    [build({}, { name: "A\udc00" }), "shipping.name"], [build({}, { address: "a".repeat(501) }), "shipping.address"],
    [build({}, { city: "c".repeat(201) }), "shipping.city"], [build({}, { postalCode: "1".repeat(33) }), "shipping.postalCode"],
    [build({}, {}, { billing: { ...address, address: "A\u0000" } }), "billing.address"]
  ] as const) {
    assert.throws(() => validateCheckout(input), (error: { code: string; message: string }) =>
      error.code === "validation_error" && error.message.startsWith(`${field} `), field);
  }
  // They have no input to mark for these, and only show the message of another code.
  for (const [input, message] of [
    [build({ phone: "1".repeat(65) }), "Shorten the phone number to 64 characters or fewer."],
    [build({ phone: "1\u0000" }), "Retype the phone number, without pasting. Some characters can't be saved."],
    [build({}, {}, { notes: "x".repeat(5001) }), "Shorten the order notes to 5000 characters or fewer."],
    [build({}, {}, { notes: "A\u0000B" }), "Retype the order notes, without pasting. Some characters can't be saved."]
  ] as const) {
    assert.throws(() => validateCheckout(input), { code: "invalid_text", message });
  }
});
