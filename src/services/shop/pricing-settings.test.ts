import assert from "node:assert/strict";
import { test } from "node:test";
import { parseShopPricing } from "./pricing-settings.js";

test("a free delivery threshold is an amount or null, and is never assumed when missing", () => {
  const pricing = (shipping: object) => ({
    currency: "ZAR", vatRate: 0.15, pricesIncludeVat: true, shipping: { domesticCountry: "ZA", domestic: 80, international: 300, ...shipping }
  });
  assert.equal(parseShopPricing(pricing({ freeOverInclVat: null }))?.shipping.freeOverInclVat, null);
  assert.equal(parseShopPricing(pricing({ freeOverInclVat: 500 }))?.shipping.freeOverInclVat, 500);
  assert.equal(parseShopPricing(pricing({})), undefined);
  assert.equal(parseShopPricing(pricing({ freeOverInclVat: -1 })), undefined);
});
