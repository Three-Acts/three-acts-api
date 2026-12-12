import type { Product } from "./models.js";

export const MAX_SELLING_PRICE = 999_999.99;

/** All supported product currencies use cents. Validate without rounding the value being sold. */
export function isSellingPrice(price: unknown): price is number {
  return typeof price === "number" && price >= 0 && price <= MAX_SELLING_PRICE && Math.round(price * 100) / 100 === price;
}

export function isInventoryCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The reservation transaction debits both counts. A draft can withhold units, never add them. */
export function effectiveInventory(published: unknown, working: unknown): number {
  return isInventoryCount(published) && isInventoryCount(working) ? Math.min(published, working) : 0;
}

export function formatMoney(amount: number, currency: string, locale = "en-US"): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount);
}

/** Human label for a product's stock state, folding "in stock but at/under the low-stock threshold" into "Low stock". */
export function availabilityLabel(product: Product, lowStockThreshold = 5): string {
  if (product.availability !== "discontinued" && !isPurchasable(product)) return "Out of stock";
  switch (product.availability) {
    case "in_stock":
      return product.inventory > 0 && product.inventory <= lowStockThreshold ? "Low stock" : "In stock";
    case "low_stock":
      return "Low stock";
    case "out_of_stock":
      return "Out of stock";
    case "preorder":
      return "Available for pre-order";
    case "discontinued":
      return "Discontinued";
    default:
      return "";
  }
}

/** Whether a product can be added to the cart: in stock, low stock or preorder, and (in-stock/low-stock cases) actually has inventory. */
export function isPurchasable(product: Pick<Product, "availability" | "inventory"> & Partial<Pick<Product, "price">>): boolean {
  if ("price" in product && !isSellingPrice(product.price)) return false;
  if (product.availability !== "in_stock" && product.availability !== "low_stock" && product.availability !== "preorder") {
    return false;
  }
  return product.availability === "preorder" || (isInventoryCount(product.inventory) && product.inventory > 0);
}
