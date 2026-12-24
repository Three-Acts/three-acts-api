import type { WebsitePayment, WebsiteRefund } from "../../contracts/commerce/website-payments.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { requestScope, sharedCms } from "../workspaces.js";
import { reserveMemberCheckout } from "./member-billing.js";
import type { ReceiptRow } from "./receipt.js";

/** A payment the website verified, for one site's attempt. */
export type HostedSession = WebsitePayment & { siteKey: string };

/** Why a payment the website reported can't be this attempt's. */
export type RefusedPayment = "credentials" | "mismatch";

export type CheckoutProduct = {
  id: string;
  slug: string;
  sku?: string;
  unitAmountMinor: number;
  currency: string;
  quantity: number;
  preorder: boolean;
};

export type CheckoutSnapshot = {
  /** The database keeps this on the attempt and carries it to the order. */
  mode?: "live" | "demo";
  order: Record<string, string | number | boolean | null>;
  customer: { updateProfile: boolean; marketingOptIn: boolean; marketingOptInChanged?: boolean };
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
  /** Set by the database from the reservation. Nothing settles without it. */
  mode?: "live" | "demo" | null;
  key_hash: string;
  request_hash: string;
  principal: string;
  amount_minor: number;
  refunded_minor?: number;
  currency: string;
  status: "reserved" | HostedSession["status"];
  provider_reference: string | null;
  /** Set when money was reported after the attempt ended unpaid. */
  late_payment_at?: string | null;
  /** What the last scheduled check found, or why a person must look at an ended attempt. */
  recovery_issue?: string | null;
  /** Set when a person closed the attempt while its payment page could still take money. */
  payable_until?: string | null;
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

/** `payableUntil` is null once the provider has ruled out another payment. */
export type ClosedPayment = { reference: string | null; issue: RefusedPayment | null; payableUntil: string | null };

export interface AttemptStore {
  getByKey(siteKey: string, keyHash: string): Promise<CheckoutAttempt | null>;
  getById(siteKey: string, id: string): Promise<CheckoutAttempt | null>;
  reserve(attempt: NewAttempt, memberNonce?: string): Promise<CheckoutAttempt>;
  recordSession(session: HostedSession, provider: string): Promise<CheckoutAttempt>;
  releaseUncreated(attempt: CheckoutAttempt): Promise<CheckoutAttempt>;
  /** Expires an abandoned test attempt, with or without a payment. */
  releaseTest(attempt: CheckoutAttempt): Promise<CheckoutAttempt>;
  /** Ends an open attempt on a person's word, with what the website last said about its payment. */
  close(attempt: CheckoutAttempt, actor: string, found: ClosedPayment): Promise<CheckoutAttempt>;
  /**
   * Lists a refused payment for a person when its attempt has ended. An open
   * attempt only remembers the amount. A paid or handled one stays as it is.
   */
  flag(session: HostedSession, issue: RefusedPayment): Promise<void>;
  handleLatePayment(siteKey: string, id: string, actor: string): Promise<CheckoutAttempt>;
  settle(session: HostedSession & { status: "paid" | "failed" | "expired" }, provider: string): Promise<CheckoutAttempt>;
  recordRefund(session: HostedSession, provider: string, refund: WebsiteRefund): Promise<CheckoutAttempt>;
  receipt?(attempt: CheckoutAttempt): Promise<ReceiptRow | null>;
}

// These specific PT409 errors roll the reservation back before provider
// creation. Key collisions, identity changes and settlement conflicts must
// retain the conservative payment recovery path.
const reservationCartErrors = new Set([
  "The published catalogue changed. Review the cart and try again.",
  "An item is no longer available for preorder.",
  "An item no longer has enough stock for this order.",
  "The discount changed or is no longer available.",
  "The selected product changed. Review your cart and choose again."
]);

export function alreadyPaid(): ApiError {
  return new ApiError(409, "payment_paid", "This payment was paid, so it can’t be closed as unpaid. Its order is under Orders.");
}

function paymentStoreError(error?: { code?: string; message?: string }, rpc?: string): never {
  if (error?.code === "PT400") throw new ApiError(400, "invalid_checkout_attempt", "The checkout attempt could not be validated.");
  if (error?.code === "PT404") throw new ApiError(404, "checkout_not_found", "Payment attempt not found.");
  if (error?.code === "PT429") {
    throw new ApiError(429, "checkout_attempt_limit", "You have three unfinished payments. Finish one of them, or try again in an hour.");
  }
  if (error?.code === "PT409") {
    if (rpc === "finance_close_checkout") throw alreadyPaid();
    if (rpc === "finance_handle_late_payment") {
      throw new ApiError(409, "no_late_payment", "This attempt has no late payment. Refresh the list.");
    }
    if (rpc === "finance_reserve_checkout" && reservationCartErrors.has(error.message ?? "")) {
      throw new ApiError(409, "cart_changed", "Your cart changed before payment. Review the updated cart.");
    }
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
  const sharedSite = sharedCms() ? requestScope() : undefined;

  async function get(siteKey: string, column: "key_hash" | "id", value: string): Promise<CheckoutAttempt | null> {
    const { data, error } = await client.from("finance_checkout_attempts").select("*")
      .eq("site_key", siteKey).eq(column, value).maybeSingle();
    if (error) paymentStoreError(error);
    return data as CheckoutAttempt | null;
  }

  async function rpc(name: string, args: Record<string, unknown>, memberNonce?: string): Promise<CheckoutAttempt> {
    const { data, error } = name === "finance_reserve_checkout" && sharedSite
      ? await reserveMemberCheckout(sharedSite, args, memberNonce)
      : await client.rpc(name, args);
    if (error || !data) paymentStoreError(error ?? undefined, name);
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

  function expire(attempt: CheckoutAttempt, reference: string | null) {
    return rpc("finance_settle_checkout", {
      p_site_key: attempt.site_key,
      p_id: attempt.id,
      p_provider: attempt.provider,
      p_reference: reference,
      p_amount_minor: attempt.amount_minor,
      p_currency: attempt.currency,
      p_status: "expired"
    });
  }

  return {
    getByKey: (siteKey, keyHash) => get(siteKey, "key_hash", keyHash),
    getById: (siteKey, id) => get(siteKey, "id", id),
    reserve: (attempt, memberNonce) => rpc("finance_reserve_checkout", {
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
    }, memberNonce),
    recordSession: (session, provider) => rpc("finance_record_session", {
      ...verifiedArguments(session, provider),
      p_redirect_url: session.redirectUrl ?? null
    }),
    releaseUncreated: (attempt) => expire(attempt, null),
    releaseTest: (attempt) => expire(attempt, attempt.provider_reference),
    close: (attempt, actor, { reference, issue, payableUntil }) => rpc("finance_close_checkout", {
      p_site_key: attempt.site_key, p_id: attempt.id, p_actor: actor,
      p_reference: reference, p_issue: issue, p_payable_until: payableUntil
    }),
    async flag({ siteKey, attemptId, reference, amountMinor, currency }, issue) {
      const { error } = await client.rpc("finance_flag_payment", {
        p_site_key: siteKey, p_id: attemptId, p_reference: reference, p_issue: issue,
        p_reported_minor: amountMinor, p_reported_currency: currency
      });
      if (error) paymentStoreError(error);
    },
    handleLatePayment: (siteKey, id, actor) => rpc("finance_handle_late_payment", { p_site_key: siteKey, p_id: id, p_actor: actor }),
    settle: (session, provider) => rpc("finance_settle_checkout", {
      ...verifiedArguments(session, provider),
      p_status: session.status
    }),
    recordRefund: (session, provider, refund) => rpc("finance_record_refund", {
      ...verifiedArguments(session, provider),
      p_refund_reference: refund.reference,
      p_refund_minor: refund.amountMinor,
      p_refund_status: refund.status
    }),
    async receipt(attempt) {
      const { data, error } = await client.from("orders")
        .select("items,item_count,subtotal,discount_total,tax_total,shipping_total,total,currency")
        .eq("payment_attempt_id", attempt.id).eq("order_number", attempt.order_number).is("shop_customer_id", null).maybeSingle();
      // An optional breakdown must never turn a confirmed payment into a failed status check.
      return error ? null : data;
    }
  };
}
