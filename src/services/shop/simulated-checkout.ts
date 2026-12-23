import { createHash, createHmac, randomUUID } from "node:crypto";
import type { AuthUser } from "../../domains/auth/index.js";
import type { CmsRecord, CmsRecordValue } from "../../domains/cms-schema/index.js";
import { shopConfig, toOrder, type CheckoutRequest, type CheckoutResponse, type Discount } from "../../domains/ecommerce/index.js";
import { getDataStore } from "../cms/resolve-store.js";
import { createSystemRecord, getRecord } from "../cms/service.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { siteKey } from "../workspaces.js";
import { cartChanged, commitLocalSimulation, hasOrderDatabase, keyConflict, localReceipt, nextLocalOrderNumber, serializeSimulation, type Simulation } from "./simulated-store.js";

type Values = Record<string, CmsRecordValue>;
type Plan = {
  values: Values;
  row: Values;
  products: Simulation["products"];
  discount?: { record: CmsRecord; discount: Discount };
  marketingOptIn?: boolean;
  lowStockThreshold: number;
};

const simulatedKey = /^simulated:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function unavailable(): never {
  throw new ApiError(503, "simulation_unavailable", "We couldn’t confirm the demo order. Retry the same order.");
}

// Keep only the receipt facts that cannot be reconstructed from an identical
// request. No second copy of contact details, notes or billing information.
function receiptFacts(id: string, values: Values): Values {
  const facts: Values = { id };
  for (const field of [
    "orderNumber", "placedAt", "status", "paymentStatus", "paymentMethod", "itemCount", "items",
    "subtotal", "discountTotal", "discountCode", "taxTotal", "shippingTotal", "total", "currency"
  ]) facts[field] = values[field];
  return facts;
}

function response(facts: Values, request: CheckoutRequest): CheckoutResponse {
  const { customer, shipping, billing } = request;
  const at = String(facts.placedAt);
  const order = toOrder({
    id: String(facts.id), createdAt: at, modifiedAt: at, publishStatus: "not_published",
    values: {
      ...facts, customerEmail: customer.email, customerName: customer.name,
      shippingName: shipping.name, shippingAddress: shipping.address, shippingCity: shipping.city,
      shippingPostalCode: shipping.postalCode, shippingCountry: shipping.country,
      ...(billing ? {
        billingName: billing.name, billingAddress: billing.address, billingCity: billing.city,
        billingPostalCode: billing.postalCode, billingCountry: billing.country
      } : {})
    }
  });
  return { order: { ...order, simulated: true } };
}

async function localCustomer(plan: Plan, request: CheckoutRequest) {
  const { shopCustomerId, placedAt, total, paymentStatus } = plan.values;
  if (!shopCustomerId) return;
  const record = await getRecord("customers", String(shopCustomerId));
  const current = record.values;
  if (String(current.email).trim().toLowerCase() !== request.customer.email) {
    throw new ApiError(409, "account_changed", "The shopper account changed. Sign in again.");
  }
  const patch: Values = {
    totalOrders: Number(current.totalOrders ?? 0) + 1, lastOrderAt: placedAt,
    ...(plan.marketingOptIn !== undefined ? { marketingOptIn: plan.marketingOptIn } : {})
  };
  if (paymentStatus === "paid") patch.lifetimeValue = Number(current.lifetimeValue ?? 0) + Number(total);
  if (!current.firstOrderAt) patch.firstOrderAt = placedAt;
  const address = request.billing ?? request.shipping;
  for (const key of ["phone", "address", "city", "postalCode", "country"] as const) {
    const value = key === "phone" ? request.customer.phone : address[key];
    if (!String(current[key] ?? "").trim() && value) patch[key] = value;
  }
  return { record, patch };
}

async function databaseCheckout(
  scope: string, keyHash: string, requestHash: string, prepare: () => Promise<Plan>
): Promise<Values> {
  const client = getServiceClient();
  if (!client) unavailable();

  const replay = async () => {
    const { data, error } = await client.from("simulated_checkouts").select("request_hash,receipt")
      .eq("site_key", scope).eq("key_hash", keyHash).maybeSingle();
    if (error) unavailable();
    if (data && data.request_hash !== requestHash) keyConflict();
    return data?.receipt as Values | undefined;
  };
  const saved = await replay();
  if (saved) return saved;
  // A concurrent request with our key may have just taken the final unit.
  const plan = await prepare().catch(async (error: unknown) => {
    const receipt = await replay();
    if (receipt) return { receipt };
    throw error;
  });
  if ("receipt" in plan) return plan.receipt;
  const id = randomUUID();
  const { data, error } = await client.rpc("commit_simulated_checkout", {
    p_site_key: scope, p_key_hash: keyHash, p_request_hash: requestHash,
    p_order: { ...plan.row, id }, p_receipt: receiptFacts(id, plan.values),
    p_products: plan.products, p_discount: plan.discount ? { ...plan.discount.discount, id: plan.discount.record.id } : null,
    p_marketing_opt_in: plan.marketingOptIn ?? null, p_low_stock: plan.lowStockThreshold
  });
  if (error?.code === "PT422") keyConflict();
  if (error?.code === "PT409") cartChanged();
  if (error || !data?.orderNumber) unavailable();
  return data as Values;
}

export async function simulatedCheckout(
  request: CheckoutRequest, user: AuthUser | null, idempotencyKey: unknown, prepare: (orderNumber: string) => Promise<Plan>
): Promise<CheckoutResponse> {
  const supplied = idempotencyKey === undefined ? `simulated:${randomUUID()}` : idempotencyKey;
  if (typeof supplied !== "string" || !simulatedKey.test(supplied)) {
    throw new ApiError(400, "invalid_checkout_key", "Use a new simulation key for this checkout.");
  }
  const key = supplied.toLowerCase();
  const scope = siteKey();
  const keyHash = createHash("sha256").update(JSON.stringify([scope, key])).digest("hex");
  const principal = user?.scope === "shop" ? [user.id, user.customerId] : "guest";
  const requestHash = createHmac("sha256", key).update(JSON.stringify([scope, principal, request])).digest("hex");
  const store = getDataStore();
  if (hasOrderDatabase(store)) {
    const plan = () => prepare(`${shopConfig.orderNumberPrefix}-${randomUUID()}`);
    return response(await databaseCheckout(scope, keyHash, requestHash, plan), request);
  }
  return serializeSimulation(store, async () => {
    const saved = await localReceipt(store, keyHash, requestHash);
    if (saved) return response(saved, request);
    const plan = await prepare(await nextLocalOrderNumber(store));
    const orderId = randomUUID();
    const receipt = receiptFacts(orderId, plan.values);
    await commitLocalSimulation(store, {
      keyHash, requestHash, receipt, products: plan.products, discountId: plan.discount?.record.id
    }, plan.discount?.record, await localCustomer(plan, request), () => createSystemRecord("orders", plan.values, "not_published", orderId));
    return response(receipt, request);
  });
}
