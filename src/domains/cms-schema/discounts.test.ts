import assert from "node:assert/strict";
import { test } from "node:test";
import { discountStatus, formatDiscountAmount } from "./discounts.js";

const now = Date.parse("2026-09-01T12:00:00Z");

test("a code that is switched off is Paused, whatever its window or usage", () => {
  assert.equal(discountStatus({ active: false, endsAt: "2025-12-02T00:00:00Z" }, now), "paused");
  assert.equal(discountStatus({ active: false, usageLimit: 1, timesUsed: 1 }, now), "paused");
});

test("a code at its usage limit is Used up, even after its end date", () => {
  assert.equal(discountStatus({ active: true, usageLimit: 20, timesUsed: 20, endsAt: "2026-04-30T00:00:00Z" }, now), "used_up");
  assert.equal(discountStatus({ active: true, usageLimit: 0, timesUsed: 900 }, now), "active");
});

test("the window decides between Scheduled, Ended and Active; blank bounds are open", () => {
  assert.equal(discountStatus({ active: true, startsAt: "2026-09-08T00:00:00Z", usageLimit: 500, timesUsed: 0 }, now), "scheduled");
  assert.equal(discountStatus({ active: true, startsAt: "2026-06-01T00:00:00Z", endsAt: "2026-08-01T00:00:00Z" }, now), "ended");
  assert.equal(discountStatus({ active: true, startsAt: "", endsAt: "" }, now), "active");
  assert.equal(discountStatus({ active: true, startsAt: "2025-01-01T00:00:00Z" }, now), "active");
});

test("a discount's amount reads as shoppers see it", () => {
  assert.equal(formatDiscountAmount({ discountType: "percentage", amount: 15 }), "15%");
  assert.equal(formatDiscountAmount({ discountType: "fixed_amount", amount: 100 }, "USD"), "$100");
  assert.equal(formatDiscountAmount({ discountType: "fixed_amount", amount: 12.5 }, "USD"), "$12.50");
  assert.equal(formatDiscountAmount({ discountType: "fixed_amount", amount: 100 }), "100");
  assert.equal(formatDiscountAmount({ discountType: "free_shipping", amount: 0 }), "—");
});
