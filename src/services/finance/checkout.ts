import { createHash, createHmac, randomUUID } from "node:crypto";
import type { CheckoutRequest, HostedCheckoutResponse, QuoteResponse } from "../../contracts/commerce/api-contract.js";
import type { AuthUser } from "../../domains/auth/index.js";
import { ApiError } from "../http.js";
import { currentSite, isHosted, siteKey, workspaceEnv } from "../workspaces.js";
import type { HostedPaymentProvider, HostedSession } from "./provider.js";
import { paymentStore, type AttemptStore, type CheckoutAttempt, type CheckoutPlan } from "./store.js";
import { createStripeProvider } from "./stripe.js";

const providerName = "stripe";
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

function sessionMatches(attempt: CheckoutAttempt, session: HostedSession): void {
  if (attempt.id !== session.attemptId || attempt.site_key !== session.siteKey || attempt.provider !== providerName ||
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
      ...(status === "pending" && attempt.redirect_url ? { redirectUrl: attempt.redirect_url } : {}),
      ...(status === "paid" ? { orderNumber: attempt.order_number } : {})
    }
  };
}

function principalFor(user: AuthUser | null): string {
  return user?.scope === "shop" ? `shop:${user.id}:${user.customerId ?? ""}` : "guest";
}

export function hostedPaymentOptions(): QuoteResponse["payment"] {
  return workspaceEnv("PAYMENT_PROVIDER") === providerName ? { mode: "hosted", methods: ["card"] } : undefined;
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

function stripeForSite(): HostedPaymentProvider {
  const secretKey = workspaceEnv("STRIPE_SECRET_KEY");
  const webhookSecret = workspaceEnv("STRIPE_WEBHOOK_SECRET");
  if (!secretKey || !webhookSecret?.startsWith("whsec_") || webhookSecret.length < 10) {
    throw new ApiError(503, "payment_provider_unconfigured", "Stripe payment is not configured for this site.");
  }
  return createStripeProvider({ secretKey, webhookSecret });
}

type HostedCheckoutOptions = {
  scope: string;
  store: AttemptStore;
  provider: HostedPaymentProvider;
  now?: () => number;
};

export function createHostedCheckout({ scope, store, provider, now = Date.now }: HostedCheckoutOptions) {
  async function applySession(attempt: CheckoutAttempt, session: HostedSession): Promise<CheckoutAttempt> {
    sessionMatches(attempt, session);
    const { status } = session;
    if (status === "pending") return store.recordSession(session, providerName);
    return store.settle({ ...session, status }, providerName);
  }

  function sameCreationCredentials(attempt: CheckoutAttempt) {
    const details = attempt.checkout_payload?.provider;
    if (!details || details.credentialFingerprint !== provider.credentialFingerprint) {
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
        if (request.paymentMethod !== "card") {
          throw new ApiError(400, "unsupported_payment_method", "Hosted checkout supports card payments for this site.");
        }
        const id = randomUUID();
        const plan = await prepare(id);
        attempt = await store.reserve({
          ...plan,
          id, siteKey: scope, provider: providerName, keyHash: digest, requestHash, principal,
          snapshot: {
            ...plan.snapshot,
            provider: { ...plan.snapshot.provider, credentialFingerprint: provider.credentialFingerprint }
          }
        });
      }
      if (attempt.principal !== principal || attempt.request_hash !== requestHash) {
        throw new ApiError(409, "idempotency_conflict", "The idempotency key was already used for another checkout.");
      }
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
        throw new ApiError(409, "payment_reconciliation_required", "This checkout requires payment reconciliation before it can be resumed.");
      }
      const { email, successUrl, cancelUrl } = sameCreationCredentials(attempt);
      const session = await provider.start({
        email, successUrl, cancelUrl,
        attemptId: attempt.id,
        siteKey: scope,
        amountMinor: attempt.amount_minor,
        currency: attempt.currency,
        expiresAt
      });
      return publicStatus(await applySession(attempt, session));
    },

    async verify(raw: Buffer, signature: string): Promise<void> {
      const session = provider.verifyWebhook(raw, signature);
      if (!session || session.siteKey !== scope) return;
      // A signed event with the right site still has to match a durable attempt.
      // No new order or checkout attempt is created by a webhook.
      const attempt = await store.getById(scope, session.attemptId);
      if (!attempt) missingAttempt();
      await applySession(attempt, session);
    },

    async reconcile(attemptId: string, providerReference?: string): Promise<HostedCheckoutResponse> {
      const attempt = await store.getById(scope, attemptId);
      if (!attempt) missingAttempt();
      const reference = attempt.provider_reference ?? providerReference;
      if (!reference) {
        if (attempt.status === "expired") return operatorStatus(attempt);
        const createdAt = Date.parse(attempt.created_at);
        if (attempt.status !== "reserved" || !Number.isFinite(createdAt) || now() - createdAt < discoveryDelayMs) {
          throw new ApiError(400, "payment_reference_required", "Supply the Checkout Session reference, or retry after the discovery window.");
        }
        sameCreationCredentials(attempt);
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

export function hostedCheckout() {
  return createHostedCheckout({ scope: siteKey(), store: paymentStore(), provider: stripeForSite() });
}

export async function hostedCheckoutStatus(attemptId: string, user: AuthUser | null, idempotencyKey: unknown) {
  // A status read only needs the database, including during a provider outage
  // or after a site disables new checkouts.
  return getHostedStatus(paymentStore(), siteKey(), attemptId, user, idempotencyKey);
}

export async function getHostedStatus(store: AttemptStore, scope: string, attemptId: string, user: AuthUser | null, idempotencyKey: unknown) {
  const digest = hash(checkoutKey(idempotencyKey));
  const attempt = await store.getById(scope, attemptId);
  if (!attempt || attempt.key_hash !== digest || attempt.principal !== principalFor(user)) missingAttempt();
  return publicStatus(attempt);
}
