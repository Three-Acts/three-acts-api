import type { CmsRecordValue } from "./types.js";

export function isProviderBackedOrder(collectionId: string, values: Record<string, CmsRecordValue>): boolean {
  return collectionId === "orders" && typeof values.paymentAttemptId === "string" && values.paymentAttemptId.length > 0;
}

/** Available fulfilment choices for a verified, provider-backed order. */
export function providerOrderFulfillmentOptions(status: unknown): readonly string[] {
  if (status === "paid") return ["paid", "fulfilled", "shipped"];
  if (status === "fulfilled") return ["fulfilled", "shipped"];
  return typeof status === "string" ? [status] : [];
}
