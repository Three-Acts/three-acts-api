import type { AuthUser } from "../../domains/auth/index.js";
import type { CmsRecord, CmsRecordValue } from "../../domains/cms-schema/index.js";
import { toOrder, type Order } from "../../domains/ecommerce/index.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { getDataStore } from "../cms/resolve-store.js";
import { sharedShopBinding } from "./project-shop.js";
import { simulatedOrderIds } from "./simulated-store.js";

function sameEmail(a: unknown, b: string): boolean {
  return String(a ?? "").trim().toLowerCase() === b.trim().toLowerCase();
}

export function hasVerifiedOrderOwnership(values: Record<string, CmsRecordValue>): boolean {
  return values.shopOwnershipRequired === true || Boolean(values.shopCustomerId || values.paymentAttemptId);
}

type Shopper = Pick<AuthUser, "email" | "customerId">;

function belongsToShopper(record: CmsRecord, user: Shopper, shared: boolean): boolean {
  if (shared || hasVerifiedOrderOwnership(record.values)) {
    return Boolean(user.customerId && record.values.shopCustomerId === user.customerId);
  }
  return sameEmail(record.values.customerEmail, user.email);
}

// Protected order-history routes authorize the user and resolve the owner
// before this read. It must not need storefront or editor collection access.
export async function shopperOrders(user: Shopper, number?: string) {
  const shared = Boolean(sharedShopBinding());
  const collection = collectionRegistry.find(({ id }) => id === "orders")!;
  const store = getDataStore();
  const records = store.listShopperOrders
    ? await store.listShopperOrders(collection, user.customerId, shared ? undefined : user.email, number)
    : (await store.listRecords(collection, {})).records;
  return records.filter((record) => (number === undefined || record.values.orderNumber === number) && belongsToShopper(record, user, shared));
}

async function orderViews(user: AuthUser, number?: string): Promise<Order[]> {
  const records = await shopperOrders(user, number);
  const simulated = await simulatedOrderIds(getDataStore(), records.map(({ id }) => id));
  return records.map((record) => {
    const order = toOrder(record);
    if (simulated.has(order.id)) order.simulated = true;
    return order;
  });
}

export async function listOrdersForShopper(user: AuthUser): Promise<Order[]> {
  return (await orderViews(user)).sort((a, b) => b.placedAt.localeCompare(a.placedAt));
}

export async function getOrderForShopper(orderNumber: string, user: AuthUser): Promise<Order | null> {
  const [order] = await orderViews(user, orderNumber);
  return order ?? null;
}
