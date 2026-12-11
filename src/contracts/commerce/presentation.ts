import type { Product } from "./models.js";

export function formatMoney(amount: number, currency: string, locale = "en-US"): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount);
}

/** Human label for a product's stock state, folding "in stock but at/under the low-stock threshold" into "Low stock". */
export function availabilityLabel(product: Product, lowStockThreshold = 5): string {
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
export function isPurchasable(product: Pick<Product, "availability" | "inventory">): boolean {
  if (product.availability !== "in_stock" && product.availability !== "low_stock" && product.availability !== "preorder") {
    return false;
  }
  return product.availability === "preorder" || product.inventory > 0;
}
