import { createHash, createHmac, randomUUID } from "node:crypto";
import { formatMoney } from "../../contracts/commerce/presentation.js";
import type { CheckoutRequest, HostedCheckoutResponse, QuoteResponse } from "../../contracts/commerce/api-contract.js";
import type { AuthUser } from "../../domains/auth/index.js";
import { getPaymentProvider } from "../shop/payments.js";
import { ApiError } from "../http.js";
import { currentSite, isHosted, siteKey, workspaceEnv } from "../workspaces.js";
import type { HostedPaymentProvider, HostedSession } from "./provider.js";
import { paymentStore, type AttemptStore, type CheckoutAttempt, type CheckoutPlan } from "./store.js";
import { hostedProviders, sitePaymentMethods } from "./registry.js";
import { guestReceipt } from "./receipt.js";
import { admitNewCheckout } from "./admission.js";

// One immutable cutoff keeps Stripe idempotency stable and the stock hold
// bounded. Stripe requires at least 30 minutes when creating a new Session.
const creationRetryMs = 10 * 60 * 1000;
const checkoutLifetimeSeconds = 45 * 60;
const discoveryDelayMs = 60 * 60 * 1000;
const providerClockMarginSecs = 60;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function checkoutAttemptId(value: unknown): string {
  if (typeof value !== "string" || !uuidV4.test(value)) {
    throw new ApiError(400, "invalid_checkout_attempt", "Use a valid checkout attempt ID.");
  }
  return value.toLowerCase();
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function checkoutKey(key: unknown): string {
  if (typeof key !== "string" || !uuidV4.test(key)) {
    throw new ApiError(400, "idempotency_key_required", "Send a UUID v4 in the Idempotency-Key header for hosted checkout.");
  }
  return key.toLowerCase();
}

function missingAttempt(): never {
  throw new ApiError(404, "checkout_not_found", "Payment attempt not found.");
}

function sessionMatches(attempt: CheckoutAttempt, session: HostedSession, provider: HostedPaymentProvider): void {
  if (attempt.id !== session.attemptId || attempt.site_key !== session.siteKey || attempt.provider !== provider.id ||
      (attempt.mode && attempt.mode !== provider.mode) || !provider.validReference(session.reference) ||
      attempt.amount_minor !== session.amountMinor || attempt.currency !== session.currency ||
      (attempt.provider_reference && attempt.provider_reference !== session.reference)) {
    throw new ApiError(409, "payment_mismatch", "The verified payment did not match this checkout.");
  }
}

function publicStatus(attempt: CheckoutAttempt): HostedCheckoutResponse {
  const status = attempt.status === "reserved" ? "pending" : attempt.status;
  return {
    payment: {
      attemptId: attempt.id,
      status,
      ...(attempt.mode === "demo" ? { testPayment: true as const } : {}),
      ...(status === "pending" && attempt.redirect_url ? { redirectUrl: attempt.redirect_url } : {}),
      ...(status === "paid" ? { orderNumber: attempt.order_number } : {}),
      ...(status === "paid" && attempt.refunded_minor ? {
        refund: {
          currency: attempt.currency.toUpperCase(),
          total: attempt.amount_minor / 100,
          refundedTotal: attempt.refunded_minor / 100
        }
      } : {})
    }
  };
}

function principalFor(user: AuthUser | null): string {
  return user?.scope === "shop" ? `shop:${user.id}:${user.customerId ?? ""}` : "guest";
}

/** Keep the payable amounts available for discount feedback without sharing provider settings. */
export class PaymentBelowMinimum extends ApiError {
  constructor(readonly amounts?: { total: string; minimum: string }) {
    super(400, "invalid_payment_amount", amounts
      ? `The total would be ${amounts.total}. The minimum payment is ${amounts.minimum}.`
      : "This store can’t accept free orders.");
  }
}

export function assertHostedTotal(amountMinor: number) {
  if (amountMinor === 0) {
    throw new PaymentBelowMinimum();
  }
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > 99_999_999) {
    throw new ApiError(400, "invalid_payment_amount", "This total is outside the payment limits. Adjust your cart and try again.");
  }
}

function assertAmount(provider: HostedPaymentProvider, currency: string, amountMinor: number) {
  assertHostedTotal(amountMinor);
  if (provider.acceptsAmount(currency, amountMinor)) return;
  const minimum = provider.minimumAmountMinor?.(currency);
  if (minimum !== undefined && amountMinor < minimum) {
    throw new PaymentBelowMinimum({
      total: formatMoney(amountMinor / 100, currency), minimum: formatMoney(minimum / 100, currency)
    });
  }
  throw new ApiError(400, "invalid_payment_amount", "This payment provider cannot accept the current cart total or currency.");
}

export function hostedPaymentOptions(currency?: string, total?: number): QuoteResponse["payment"] {
  const selected = workspaceEnv("PAYMENT_PROVIDER");
  if (selected === undefined || selected === "mock") {
    getPaymentProvider();
    return undefined;
  }
  const provider = hostedProviders.resolve(selected);
  hostedReturnUrls("readiness");
  paymentStore();
  if (currency !== undefined && total !== undefined) assertAmount(provider, currency.toLowerCase(), Math.round(total * 100));
  return { mode: "hosted", provider: provider.id, methods: sitePaymentMethods(provider), ...(provider.mode === "demo" ? { testMode: true as const } : {}) };
}

/** Preserve diagnostic errors internally and expose one safe category to public callers. */
export function publicPaymentOptions(currency?: string, total?: number): QuoteResponse["payment"] {
  try {
    return hostedPaymentOptions(currency, total);
  } catch (error) {
    // This synchronous selection checks configuration only, before any network I/O.
    if (error instanceof ApiError && error.status === 503) {
      throw new ApiError(503, "payment_unavailable", "Online payment is currently unavailable.");
    }
    throw error;
  }
}

export function hostedReturnUrls(attemptId: string) {
  const configured = workspaceEnv("PAYMENT_RETURN_ORIGIN") || currentSite()?.siteUrl;
  if (configured) {
    try {
      const url = new URL(configured);
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if ((url.protocol === "https:" || (!isHosted() && url.protocol === "http:" && loopback)) &&
          !url.username && !url.password && configured === url.origin) {
        return {
          successUrl: `${url.origin}/checkout/complete?attempt=${attemptId}`,
          cancelUrl: `${url.origin}/checkout?paymentCanceled=1&attempt=${attemptId}`
        };
      }
    } catch {
      // Fall through to the same sanitized configuration error.
    }
  }
  throw new ApiError(503, "payment_return_unconfigured", "Configure an approved website return origin for hosted checkout.");
}

type HostedCheckoutOptions = {
  scope: string;
  store: AttemptStore;
  provider: HostedPaymentProvider;
  /** Runs before a new attempt reserves stock. Existing attempts always continue. */
  admit?: () => Promise<void>;
  now?: () => number;
};

export function createHostedCheckout({ scope, store, provider, admit, now = Date.now }: HostedCheckoutOptions) {
  const providerName = provider.id;
  function assertProvider(attempt: CheckoutAttempt) {
    if (attempt.provider !== providerName) {
      throw new ApiError(409, "payment_mode_changed", "The payment provider changed. Check the original attempt before starting another checkout.");
    }
  }

  async function applySession(attempt: CheckoutAttempt, session: HostedSession): Promise<CheckoutAttempt> {
    sessionMatches(attempt, session, provider);
    const { status } = session;
    if (status === "pending") return store.recordSession(session, providerName);
    return store.settle({ ...session, status }, providerName);
  }

  function sameCreationCredentials(attempt: CheckoutAttempt, operation: "start" | "reconcile") {
    const details = attempt.checkout_payload?.provider;
    if (!details || details.credentialFingerprint !== provider.credentialFingerprint) {
      if (operation === "start") {
        throw new ApiError(409, "payment_credentials_changed", "Check this payment before trying again.", { attemptId: attempt.id });
      }
      throw new ApiError(409, "payment_credentials_changed", "Reconcile this checkout with the provider credential used to start it.");
    }
    return details;
  }

  function operatorStatus(attempt: CheckoutAttempt): HostedCheckoutResponse {
    const result = publicStatus(attempt);
    delete result.payment.redirectUrl;
    return result;
  }

  return {
    async start(
      request: CheckoutRequest,
      user: AuthUser | null,
      idempotencyKey: unknown,
      prepare: (attemptId: string) => Promise<CheckoutPlan>
    ): Promise<HostedCheckoutResponse> {
      const key = checkoutKey(idempotencyKey);
      const digest = hash(key);
      const principal = principalFor(user);
      const requestHash = createHmac("sha256", key).update(JSON.stringify({ scope, principal, request })).digest("hex");
      let attempt = await store.getByKey(scope, digest);
      if (!attempt) {
        if (!sitePaymentMethods(provider).includes(request.paymentMethod)) {
          throw new ApiError(400, "unsupported_payment_method", "This payment method is unavailable for this site.");
        }
        await admit?.();
        const id = randomUUID();
        const plan = await prepare(id);
        assertAmount(provider, plan.currency, plan.amountMinor);
        attempt = await store.reserve({
          ...plan,
          id, siteKey: scope, provider: providerName, keyHash: digest, requestHash, principal,
          snapshot: {
            ...plan.snapshot,
            mode: provider.mode,
            provider: { ...plan.snapshot.provider, credentialFingerprint: provider.credentialFingerprint }
          }
        });
      }
      if (attempt.principal !== principal || attempt.request_hash !== requestHash) {
        throw new ApiError(409, "idempotency_conflict", "The idempotency key was already used for another checkout.");
      }
      assertProvider(attempt);
      const createdAt = Date.parse(attempt.created_at);
      if (!Number.isFinite(createdAt)) {
        throw new ApiError(503, "invalid_payment_attempt_state", "The stored payment attempt could not be resumed.");
      }
      const expiresAt = Math.floor(createdAt / 1000) + checkoutLifetimeSeconds;
      if (attempt.status === "pending" && attempt.provider_reference &&
          (!attempt.redirect_url || now() >= expiresAt * 1000)) {
        const verified = await provider.retrieve(attempt.provider_reference);
        return publicStatus(await applySession(attempt, verified));
      }
      if (attempt.status !== "reserved") return publicStatus(attempt);

      if (now() - createdAt >= creationRetryMs || !attempt.checkout_payload) {
        // The exact request, site and principal have been verified. Let the
        // original caller recover the status binding even if start was lost.
        throw new ApiError(409, "payment_reconciliation_required", "Check this payment before trying again.", { attemptId: attempt.id });
      }
      const { email, successUrl, cancelUrl } = sameCreationCredentials(attempt, "start");
      const session = await provider.start({
        email, successUrl, cancelUrl, paymentMethod: request.paymentMethod,
        attemptId: attempt.id,
        siteKey: scope,
        amountMinor: attempt.amount_minor,
        currency: attempt.currency,
        expiresAt
      });
      return publicStatus(await applySession(attempt, session));
    },

    async verify(raw: Buffer, signature: string): Promise<void> {
      const session = await provider.verifyWebhook(raw, signature);
      if (!session || session.siteKey !== scope) return;
      // A signed event with the right site still has to match a durable attempt.
      // No new order or checkout attempt is created by a webhook.
      const attempt = await store.getById(scope, session.attemptId);
      if (!attempt) missingAttempt();
      if (session.refund) {
        sessionMatches(attempt, session, provider);
        if (session.status !== "paid" || attempt.status !== "paid" || attempt.provider_reference !== session.reference ||
            !store.recordRefund || !Number.isSafeInteger(session.refund.amountMinor) ||
            session.refund.amountMinor <= 0 || session.refund.amountMinor > attempt.amount_minor) {
          throw new ApiError(409, "payment_mismatch", "The refund could not be matched to a settled payment.");
        }
        await store.recordRefund(session, providerName, session.refund);
        return;
      }
      await applySession(attempt, session);
    },

    async reconcile(attemptId: string, providerReference?: string): Promise<HostedCheckoutResponse> {
      const attempt = await store.getById(scope, attemptId);
      if (!attempt) missingAttempt();
      assertProvider(attempt);
      if (providerReference !== undefined && !provider.validReference(providerReference)) {
        throw new ApiError(400, "invalid_payment_reference", "The payment reference was not valid.");
      }
      const reference = attempt.provider_reference ?? providerReference;
      if (!reference) {
        if (attempt.status === "expired") return operatorStatus(attempt);
        const createdAt = Date.parse(attempt.created_at);
        if (attempt.status !== "reserved" || !Number.isFinite(createdAt) || now() - createdAt < discoveryDelayMs) {
          throw new ApiError(400, "payment_reference_required", "Supply the provider reference, or retry after the discovery window.");
        }
        sameCreationCredentials(attempt, "reconcile");
        const createdAtSeconds = Math.floor(createdAt / 1000);
        const discovered = await provider.findSession({
          attemptId, siteKey: scope,
          createdAfter: createdAtSeconds - providerClockMarginSecs,
          createdBefore: createdAtSeconds + checkoutLifetimeSeconds + providerClockMarginSecs
        });
        if (discovered) return operatorStatus(await applySession(attempt, discovered));
        return operatorStatus(await store.releaseUncreated(attempt));
      }
      if (providerReference && reference !== providerReference) {
        throw new ApiError(409, "payment_mismatch", "The supplied reference did not match this checkout.");
      }
      const verified = await provider.retrieve(reference);
      return operatorStatus(await applySession(attempt, verified));
    }
  };
}

/** Use a server-selected provider ID for a callback or recovery, never one from checkout input. */
export function hostedCheckout(providerId = workspaceEnv("PAYMENT_PROVIDER")) {
  return createHostedCheckout({
    scope: siteKey(), store: paymentStore(), provider: hostedProviders.resolve(providerId), admit: admitNewCheckout
  });
}

export async function reconcileHostedCheckout(attemptId: string, providerReference?: string) {
  const attempt = await paymentStore().getById(siteKey(), attemptId);
  if (!attempt) missingAttempt();
  return hostedCheckout(attempt.provider).reconcile(attemptId, providerReference);
}

export async function hostedCheckoutStatus(attemptId: string, user: AuthUser | null, idempotencyKey: unknown) {
  // A status read only needs the database, including during a provider outage
  // or after a site disables new checkouts.
  return getHostedStatus(paymentStore(), siteKey(), attemptId, user, idempotencyKey);
}

export async function getHostedStatus(
  store: AttemptStore, scope: string, attemptId: string, user: AuthUser | null, idempotencyKey: unknown,
  includeGuestReceipt = workspaceEnv("PAYMENT_GUEST_RECEIPT") === "true"
) {
  const digest = hash(checkoutKey(idempotencyKey));
  const attempt = await store.getById(scope, attemptId);
  if (!attempt || attempt.key_hash !== digest || attempt.principal !== principalFor(user)) missingAttempt();
  const result = publicStatus(attempt);
  if (includeGuestReceipt && attempt.principal === "guest" && attempt.status === "paid" && store.receipt) {
    const row = await store.receipt(attempt).catch(() => null);
    result.payment.receipt = row ? guestReceipt(attempt, row) ?? null : null;
  }
  return result;
}
