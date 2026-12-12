import type { HostedCheckoutResponse } from "../../contracts/commerce/api-contract.js";
import { parseOrderItems } from "../../domains/ecommerce/mappers.js";
import type { CheckoutAttempt } from "./store.js";

export type ReceiptRow = {
  items: string;
  item_count: number;
  currency: string;
  subtotal: number;
  discount_total: number;
  tax_total: number;
  shipping_total: number;
  total: number;
};

const minor = (amount: number) => Math.round(amount * 100);

/** The guest projection is an allowlist. Never forward the stored lines or an account order. */
export function guestReceipt(attempt: CheckoutAttempt, row: ReceiptRow): HostedCheckoutResponse["payment"]["receipt"] {
  if (attempt.status !== "paid" || attempt.principal !== "guest" ||
      row.currency !== attempt.currency.toUpperCase() || minor(row.total) !== attempt.amount_minor ||
      ![row.total, row.subtotal, row.discount_total, row.tax_total, row.shipping_total].every(n => Number.isFinite(n) && n >= 0) ||
      minor(row.subtotal) - minor(row.discount_total) + minor(row.tax_total) + minor(row.shipping_total) !== attempt.amount_minor) return;
  const lines = parseOrderItems(row.items);
  if (!lines.length || lines.some(line => !Number.isSafeInteger(line.quantity) || line.quantity < 1 ||
      line.currency !== row.currency || !Number.isFinite(line.lineTotal) || line.lineTotal < 0) ||
      lines.reduce((sum, line) => sum + line.quantity, 0) !== row.item_count) return;
  return {
    items: lines.map(({ title, quantity, lineTotal }) => ({ title, quantity, lineTotal })),
    currency: row.currency,
    subtotal: row.subtotal,
    discountTotal: row.discount_total,
    taxTotal: row.tax_total,
    shippingTotal: row.shipping_total,
    total: row.total
  };
}
