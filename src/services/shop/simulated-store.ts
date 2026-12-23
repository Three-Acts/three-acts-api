import { CmsError, collectionRegistry, type CmsCollection, type CmsRecord, type CmsRecordValue } from "../../domains/cms-schema/index.js";
import { discountStatus } from "../../domains/cms-schema/discounts.js";
import { shopConfig } from "../../domains/ecommerce/index.js";
import type { CmsDataStore } from "../cms/store.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { siteKey } from "../workspaces.js";

type Values = Record<string, CmsRecordValue>;
type Line = { id: string; quantity: number; preorder: boolean; slug: string; price: number; currency: string; sku?: string };
export type Simulation = {
  keyHash: string;
  requestHash: string;
  products: Line[];
  discountId?: string;
  receipt: Values;
};

// Local memory/file stores only. Kept out of the collection registry, editor
// reads and site exports. Database previews use a transaction and a trigger.
const ledger: CmsCollection = {
  id: ".simulated-checkouts", label: "Simulated checkouts", tableName: "simulated_checkouts",
  mode: "data", fields: [], listColumns: []
};
const products = collectionRegistry.find(({ id }) => id === "products")!;
const discounts = collectionRegistry.find(({ id }) => id === "discount-codes")!;
const customers = collectionRegistry.find(({ id }) => id === "customers")!;
const orders = collectionRegistry.find(({ id }) => id === "orders")!;
const writes = new WeakMap<CmsDataStore, Promise<void>>();

/** Orders live in a database that commits stock, discounts and receipts together. Never use the local ledger there. */
export const hasOrderDatabase = (store: CmsDataStore) => store.name === "supabase" || store.name === "shared";

/** Keep pricing, order numbering, redemption and cancellation in the same
 * queue. A rejected order must not block a later attempt. */
export function serializeSimulation<T>(store: CmsDataStore, run: () => Promise<T>): Promise<T> {
  const next = (writes.get(store) ?? Promise.resolve()).then(run);
  writes.set(store, next.then(() => {}, () => {}));
  return next;
}

export function cartChanged(): never {
  throw new ApiError(409, "cart_changed", "Stock or discount availability changed. Review your cart before trying again.");
}

export function keyConflict(): never {
  throw new ApiError(409, "idempotency_conflict", "The checkout details changed. Check your orders before trying again.");
}

export async function localReceipt(store: CmsDataStore, keyHash: string, requestHash: string): Promise<Values | undefined> {
  const record = await store.getRecord(ledger, keyHash);
  if (!record) return;
  if (record.values.requestHash !== requestHash) keyConflict();
  return JSON.parse(String(record.values.receipt)) as Values;
}

/** Only check IDs already authorized for this shopper. No receipt or payment
 * details leave the ledger, and switching providers cannot rewrite history. */
export async function simulatedOrderIds(store: CmsDataStore, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (!ids.length) return found;
  const scope = siteKey();
  if (!hasOrderDatabase(store)) {
    // Each local store is already scoped to its site, including old fixtures
    // written before the ledger also recorded the site key.
    const wanted = new Set(ids);
    const { records } = await store.listRecords(ledger, {});
    for (const { values } of records) {
      if (values.siteKey !== undefined && values.siteKey !== scope) continue;
      if (typeof values.orderId === "string" && wanted.has(values.orderId)) found.add(values.orderId);
    }
    return found;
  }
  const client = getServiceClient();
  if (!client) throw new CmsError("unavailable", "Order history is temporarily unavailable.");
  // Keep each indexed lookup under 5 KB of UUIDs in the PostgREST URL.
  const batch = 100;
  for (let start = 0; start < ids.length; start += batch) {
    const { data, error } = await client.from("simulated_checkouts").select("order_id")
      .eq("site_key", scope).in("order_id", ids.slice(start, start + batch));
    // Older databases predate simulation receipts.
    if (error?.code === "PGRST205" || error?.code === "42P01") return found;
    if (error) throw new CmsError("unavailable", "Order history is temporarily unavailable.");
    for (const row of data) found.add(row.order_id);
  }
  return found;
}

/** Replayable receipts outlive deleted orders and still own their numbers. */
export async function nextLocalOrderNumber(store: CmsDataStore): Promise<string> {
  const prefix = `${shopConfig.orderNumberPrefix}-`;
  const [current, history] = await Promise.all([store.listRecords(orders, {}), store.listRecords(ledger, {})]);
  let max = 10000n;
  function include(value: unknown) {
    if (typeof value !== "string" || !value.startsWith(prefix)) return;
    const suffix = value.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) return;
    const number = BigInt(suffix);
    if (number > max) max = number;
  }
  for (const { values } of current.records) include(values.orderNumber);
  for (const { values } of history.records) include(JSON.parse(String(values.receipt)).orderNumber);
  return `${prefix}${max + 1n}`;
}

// Local fixtures have one writer process. Undo successful steps in reverse
// order if a later write fails. Never overwrite an intervening editor save.
type Undo = () => Promise<unknown>;
async function applyChanges<T>(store: CmsDataStore, commit: (change: Change, undo: Undo[]) => Promise<T>): Promise<T> {
  const undo: Undo[] = [];
  const change: Change = async (collection, current, patch, liveValuesPatch) => {
    const next = { ...current, values: { ...current.values, ...patch } };
    const result = await store.updateRecord(collection, next, current.modifiedAt, { liveValuesPatch });
    if (!result || result === "conflict") cartChanged();
    undo.push(() => store.updateRecord(collection, current, result.modifiedAt, { liveValuesPatch: current.liveValues ?? undefined }));
    return result;
  };
  try {
    return await commit(change, undo);
  } catch (error) {
    const restored = await Promise.allSettled(undo.reverse().map((restore) => restore()));
    if (restored.some((step) => step.status === "rejected" || !step.value || step.value === "conflict")) {
      throw new CmsError("unavailable", "A checkout write failed. Check the local demo records before retrying.");
    }
    throw error;
  }
}
type Change = (collection: CmsCollection, current: CmsRecord, patch: Values, livePatch?: Values) => Promise<CmsRecord>;

function stockPatch(values: Values, delta: number): Values {
  const before = Number(values.inventory);
  const inventory = before + delta;
  if (!Number.isSafeInteger(before) || before < 0 || inventory < 0) cartChanged();
  const status = values.availability;
  const tracked = status === "in_stock" || status === "low_stock" || (delta > 0 && status === "out_of_stock" && before === 0);
  const availability = inventory === 0 ? "out_of_stock" : inventory <= shopConfig.lowStockThreshold ? "low_stock" : "in_stock";
  return { inventory, ...(tracked ? { availability } : {}) };
}

async function adjustStock(store: CmsDataStore, change: Change, lines: Line[], direction: 1 | -1) {
  for (const line of lines) {
    const product = await store.getRecord(products, line.id);
    const live = product?.liveValues;
    if (direction < 0 && (!live || live.slug !== line.slug || live.price !== line.price || live.currency !== line.currency ||
        (line.sku !== undefined && line.sku !== live.sku) ||
        (line.preorder ? live.availability !== "preorder" : !["in_stock", "low_stock"].includes(String(live.availability))))) cartChanged();
    if (!product || line.preorder) continue;
    const delta = line.quantity * direction;
    await change(products, product, stockPatch(product.values, delta), live ? stockPatch(live, delta) : undefined);
  }
}

export function commitLocalSimulation(
  store: CmsDataStore, attempt: Simulation, discount: CmsRecord | undefined,
  customer: { record: CmsRecord; patch: Values } | undefined, insertOrder: () => Promise<CmsRecord>
) {
  return applyChanges(store, async (change, undo) => {
    await adjustStock(store, change, attempt.products, -1);
    if (discount) {
      const used = Number(discount.values.timesUsed ?? 0);
      if (discountStatus(discount.values) !== "active") cartChanged();
      await change(discounts, discount, { timesUsed: used + 1 });
    }
    if (customer) await change(customers, customer.record, customer.patch);
    const order = await insertOrder();
    undo.push(() => store.deleteRecord(orders, order.id));
    const held = order.values.paymentStatus === "awaiting";
    await store.insertRecords(ledger, [{
      id: attempt.keyHash, publishStatus: "not_published", values: {
        siteKey: siteKey(), orderId: order.id, requestHash: attempt.requestHash, receipt: JSON.stringify(attempt.receipt),
        state: held ? "held" : "settled",
        products: held ? JSON.stringify(attempt.products.filter(({ preorder }) => !preorder)) : "[]",
        discountId: held ? attempt.discountId ?? "" : ""
      }
    }]);
    return order;
  });
}

async function localHold(store: CmsDataStore, orderId: string) {
  const { records } = await store.listRecords(ledger, {});
  return records.find(({ values }) => values.orderId === orderId);
}

export function deleteLocalOrder(store: CmsDataStore, id: string) {
  return serializeSimulation(store, async () => {
    if ((await localHold(store, id))?.values.state === "held") {
      throw new CmsError("validation", "Cancel the pending order to release stock before deleting it.");
    }
    return store.deleteRecord(orders, id);
  });
}

export function saveLocalOrder(store: CmsDataStore, next: CmsRecord, expectedModifiedAt?: string) {
  return serializeSimulation(store, async () => {
    const hold = await localHold(store, next.id);
    const { status, paymentStatus } = next.values;
    const cancelling = status === "cancelled" && (paymentStatus === "awaiting" || paymentStatus === "failed");
    if (hold?.values.state === "released" && !cancelling) {
      throw new CmsError("validation", "This order’s stock was released. Place a new order to reserve it again.");
    }
    if (!hold || hold.values.state !== "held" || (status === "pending" && paymentStatus === "awaiting")) {
      return store.updateRecord(orders, next, expectedModifiedAt);
    }
    if (!cancelling && (paymentStatus !== "paid" || status === "cancelled")) {
      throw new CmsError("validation", "Cancel this pending order or mark its payment as paid.");
    }
    return applyChanges(store, async (change) => {
      const current = await store.getRecord(orders, next.id);
      if (!current) return null;
      if (expectedModifiedAt !== undefined && expectedModifiedAt !== current.modifiedAt) return "conflict" as const;
      if (cancelling) {
        await adjustStock(store, change, JSON.parse(String(hold.values.products)) as Line[], 1);
        if (hold.values.discountId) {
          const discount = await store.getRecord(discounts, String(hold.values.discountId));
          if (discount) await change(discounts, discount, { timesUsed: Math.max(0, Number(discount.values.timesUsed) - 1) });
        }
      }
      await change(ledger, hold, { state: cancelling ? "released" : "settled", products: "[]", discountId: "" });
      return change(orders, current, next.values);
    });
  });
}
