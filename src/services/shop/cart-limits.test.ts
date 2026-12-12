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
