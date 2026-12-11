import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import type { HostedSession } from "./provider.js";

export type CheckoutProduct = {
  id: string;
  slug: string;
  unitAmountMinor: number;
  currency: string;
  quantity: number;
  preorder: boolean;
};

export type CheckoutSnapshot = {
  order: Record<string, string | number | boolean | null>;
  customer: { updateProfile: boolean; marketingOptIn: boolean };
  provider: { email: string; successUrl: string; cancelUrl: string; credentialFingerprint?: string };
  discount?: { code: string; kind: string; amount: number; minimumSubtotal: number };
  lowStockThreshold: number;
};

export type CheckoutPlan = {
  amountMinor: number;
  currency: string;
  orderNumber: string;
  snapshot: CheckoutSnapshot;
  products: CheckoutProduct[];
  discountId?: string;
};

export type CheckoutAttempt = {
  id: string;
  site_key: string;
  provider: string;
  key_hash: string;
  request_hash: string;
  principal: string;
  amount_minor: number;
  currency: string;
  status: "reserved" | HostedSession["status"];
  provider_reference: string | null;
  redirect_url: string | null;
  order_number: string;
  checkout_payload: CheckoutSnapshot | null;
  created_at: string;
};

export type NewAttempt = CheckoutPlan & {
  id: string;
  siteKey: string;
  provider: string;
  keyHash: string;
  requestHash: string;
  principal: string;
};

export interface AttemptStore {
  getByKey(siteKey: string, keyHash: string): Promise<CheckoutAttempt | null>;
  getById(siteKey: string, id: string): Promise<CheckoutAttempt | null>;
  reserve(attempt: NewAttempt): Promise<CheckoutAttempt>;
  recordSession(session: HostedSession, provider: string): Promise<CheckoutAttempt>;
  releaseUncreated(attempt: CheckoutAttempt): Promise<CheckoutAttempt>;
  settle(session: HostedSession & { status: "paid" | "failed" | "expired" }, provider: string): Promise<CheckoutAttempt>;
}

function paymentStoreError(error?: { code?: string }): never {
  if (error?.code === "PT400") throw new ApiError(400, "invalid_checkout_attempt", "The checkout attempt could not be validated.");
  if (error?.code === "PT404") throw new ApiError(404, "checkout_not_found", "Payment attempt not found.");
  if (error?.code === "PT429") {
    throw new ApiError(429, "checkout_attempt_limit", "Resume or reconcile an existing payment attempt before starting another.");
  }
  if (error?.code === "PT409") {
    throw new ApiError(409, "payment_conflict", "Payment could not be applied to this checkout. Refresh the cart, or reconcile the existing payment attempt.");
  }
  throw new ApiError(503, "payment_store_unavailable", "The checkout database is unavailable. Retry with the same idempotency key.");
}

function requirePaymentDatabase() {
  const client = getServiceClient();
  if (!client) throw new ApiError(503, "payment_store_unavailable", "Hosted payment requires a persistent site database.");
  return client;
}

export function paymentStore(): AttemptStore {
  const client = requirePaymentDatabase();

  async function get(siteKey: string, column: "key_hash" | "id", value: string): Promise<CheckoutAttempt | null> {
    const { data, error } = await client.from("finance_checkout_attempts").select("*")
      .eq("site_key", siteKey).eq(column, value).maybeSingle();
    if (error) paymentStoreError(error);
    return data as CheckoutAttempt | null;
  }

  async function rpc(name: string, args: Record<string, unknown>): Promise<CheckoutAttempt> {
    const { data, error } = await client.rpc(name, args);
    if (error || !data) paymentStoreError(error ?? undefined);
    return data as CheckoutAttempt;
  }

  function verifiedArguments(session: HostedSession, provider: string) {
    return {
      p_site_key: session.siteKey,
      p_id: session.attemptId,
      p_provider: provider,
      p_reference: session.reference,
      p_amount_minor: session.amountMinor,
      p_currency: session.currency
    };
  }

  return {
    getByKey: (siteKey, keyHash) => get(siteKey, "key_hash", keyHash),
    getById: (siteKey, id) => get(siteKey, "id", id),
    reserve: (attempt) => rpc("finance_reserve_checkout", {
      p_id: attempt.id,
      p_site_key: attempt.siteKey,
      p_provider: attempt.provider,
      p_key_hash: attempt.keyHash,
      p_request_hash: attempt.requestHash,
      p_principal: attempt.principal,
      p_amount_minor: attempt.amountMinor,
      p_currency: attempt.currency,
      p_order_number: attempt.orderNumber,
      p_checkout_payload: attempt.snapshot,
      p_products: attempt.products,
      p_discount_id: attempt.discountId ?? null
    }),
    recordSession: (session, provider) => rpc("finance_record_session", {
      ...verifiedArguments(session, provider),
      p_redirect_url: session.redirectUrl ?? null
    }),
    releaseUncreated: (attempt) => rpc("finance_settle_checkout", {
      p_site_key: attempt.site_key,
      p_id: attempt.id,
      p_provider: attempt.provider,
      p_reference: null,
      p_amount_minor: attempt.amount_minor,
      p_currency: attempt.currency,
      p_status: "expired"
    }),
    settle: (session, provider) => rpc("finance_settle_checkout", {
      ...verifiedArguments(session, provider),
      p_status: session.status
    })
  };
}
