import type { AuthUser } from "../../domains/auth/index.js";
import type { CmsRecord, CmsRecordValue } from "../../domains/cms-schema/index.js";
import { toOrder, type Order } from "../../domains/ecommerce/index.js";
import { findRecords } from "../cms/service.js";
import { sharedShopBinding } from "./project-shop.js";

function sameEmail(a: unknown, b: string): boolean {
  return String(a ?? "").trim().toLowerCase() === b.trim().toLowerCase();
}

export function hasVerifiedOrderOwnership(values: Record<string, CmsRecordValue>): boolean {
  return values.shopOwnershipRequired === true || Boolean(values.shopCustomerId || values.paymentAttemptId);
}

function belongsToShopper(record: CmsRecord, user: AuthUser, shared: boolean): boolean {
  if (shared || hasVerifiedOrderOwnership(record.values)) {
    return Boolean(user.customerId && record.values.shopCustomerId === user.customerId);
  }
  return sameEmail(record.values.customerEmail, user.email);
}

/** Shared and provider-backed orders only recognise an authenticated customer ID. */
export async function listOrdersForShopper(user: AuthUser): Promise<Order[]> {
  const shared = Boolean(sharedShopBinding());
  const records = await findRecords("orders", (record) => belongsToShopper(record, user, shared));
  return records.map(toOrder).sort((a, b) => b.placedAt.localeCompare(a.placedAt));
}

export async function getOrderForShopper(orderNumber: string, user: AuthUser): Promise<Order | null> {
  const shared = Boolean(sharedShopBinding());
  const [record] = await findRecords("orders", (candidate) =>
    candidate.values.orderNumber === orderNumber && belongsToShopper(candidate, user, shared)
  );
  return record ? toOrder(record) : null;
}
