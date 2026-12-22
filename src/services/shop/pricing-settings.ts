import { money, type ShopPricing } from "../../domains/ecommerce/index.js";

export function validMoney(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(Math.round(value * 100)) && value >= 0 && value === money(value);
}

const isCountry = (value: unknown) => typeof value === "string" && /^[A-Z]{2}$/.test(value);

/** Keeps the known settings of a complete policy. Anything else returns undefined. */
export function parseShopPricing(input: unknown): ShopPricing | undefined {
  if (!input || typeof input !== "object") return;
  const { currency, vatRate, pricesIncludeVat, shipping } = input as ShopPricing;
  if (!shipping || typeof shipping !== "object") return;
  const { domesticCountry, defaultCountry, delivery, domestic, international, freeOverInclVat, collection } = shipping;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
      typeof vatRate !== "number" || !(vatRate >= 0 && vatRate <= 1) || Math.round(vatRate * 10_000) / 10_000 !== vatRate ||
      typeof pricesIncludeVat !== "boolean" || !isCountry(domesticCountry) ||
      (defaultCountry != null && !isCountry(defaultCountry)) ||
      (delivery !== undefined && typeof delivery !== "boolean") ||
      ![domestic, international, freeOverInclVat ?? 0].every(validMoney) || freeOverInclVat === undefined ||
      (collection !== undefined && collection !== 0)) return;
  return { currency, vatRate, pricesIncludeVat, shipping: {
    domesticCountry, defaultCountry, delivery, domestic, international, freeOverInclVat, collection: 0
  } };
}

export function readShopPricing(raw: string): ShopPricing | undefined {
  try {
    return parseShopPricing(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
