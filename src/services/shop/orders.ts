import type { AuthUser } from "../../domains/auth/index.js";
import type { CmsRecord, CmsRecordValue } from "../../domains/cms-schema/index.js";
import { toOrder, type Order } from "../../domains/ecommerce/index.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { getDataStore } from "../cms/resolve-store.js";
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

// Protected order-history routes authorize the user and resolve the owner
// before this read. It must not need storefront or editor collection access.
async function shopperOrders(user: AuthUser, number?: string) {
  const shared = Boolean(sharedShopBinding());
  const collection = collectionRegistry.find(({ id }) => id === "orders")!;
  const store = getDataStore();
  const records = store.listShopperOrders
    ? await store.listShopperOrders(collection, user.customerId, shared ? undefined : user.email, number)
    : (await store.listRecords(collection, {})).records;
  return records.filter((record) => (number === undefined || record.values.orderNumber === number) && belongsToShopper(record, user, shared));
}

export async function listOrdersForShopper(user: AuthUser): Promise<Order[]> {
  const records = await shopperOrders(user);
  return records.map(toOrder).sort((a, b) => b.placedAt.localeCompare(a.placedAt));
}

export async function getOrderForShopper(orderNumber: string, user: AuthUser): Promise<Order | null> {
  const [record] = await shopperOrders(user, orderNumber);
  return record ? toOrder(record) : null;
}
