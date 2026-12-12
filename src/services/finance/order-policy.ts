import { CmsError, isProviderBackedOrder, providerOrderFulfillmentOptions, type CmsRecordValue } from "../../domains/cms-schema/index.js";

type OrderValues = Record<string, CmsRecordValue>;

export function hasVerifiedPayment(values: OrderValues): boolean {
  return isProviderBackedOrder("orders", values);
}

export function requireOrderDeletionAllowed(values: OrderValues): void {
  if (hasVerifiedPayment(values)) {
    throw new CmsError("readonly", "Orders with verified payments must be retained for reconciliation.");
  }
}

export function requireOrderUpdateAllowed(existing: OrderValues, next: OrderValues): void {
  if (!hasVerifiedPayment(existing)) return;

  if (next.paymentStatus !== existing.paymentStatus || next.refundedTotal !== existing.refundedTotal) {
    throw new CmsError("readonly", "The payment provider controls this order’s payment status and refunds.");
  }
  if (next.status !== existing.status && !providerOrderFulfillmentOptions(existing.status).includes(String(next.status))) {
    throw new CmsError("validation", "A verified order can only advance to fulfilled or shipped.");
  }
}
