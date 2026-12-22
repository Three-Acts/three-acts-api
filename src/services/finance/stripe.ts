import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ApiError } from "../http.js";
import { paymentCredentials } from "./credentials.js";
import type { HostedPaymentProvider, HostedProviderRegistration, HostedSession, HostedSessionRequest, VerifiedEvent } from "./provider.js";

type StripeOptions = {
  secretKey: string;
  webhookSecret?: string;
  refunds?: boolean;
  fetcher?: typeof fetch;
  now?: () => number;
};

const minimumMinorAmounts = new Map([["usd", 50], ["eur", 50], ["gbp", 30], ["zar", 50]]);

function acceptsAmount(currency: string, amountMinor: number): boolean {
  const minimum = minimumMinorAmounts.get(currency);
  return minimum !== undefined && Number.isSafeInteger(amountMinor) && amountMinor >= minimum && amountMinor <= 99_999_999;
}

export const stripeRegistration: HostedProviderRegistration = {
  id: "stripe",
  credentialKeys: paymentCredentials.stripe,
  catalog: {
    label: "Stripe",
    credentials: [
      { name: "STRIPE_SECRET_KEY", label: "Secret key" },
      { name: "STRIPE_WEBHOOK_SECRET", label: "Webhook signing secret" }
    ],
    methods: [{ id: "card", label: "Card" }],
    currencies: [...minimumMinorAmounts.keys()].map((currency) => currency.toUpperCase())
  },
  create(read) {
    const secretKey = read("STRIPE_SECRET_KEY");
    const webhookSecret = read("STRIPE_WEBHOOK_SECRET");
    if (!secretKey || !webhookSecret?.startsWith("whsec_") || webhookSecret.length < 10) {
      throw new ApiError(503, "payment_provider_unconfigured", "Stripe payment is not configured for this site.");
    }
    return createStripeProvider({ secretKey, webhookSecret, refunds: read("PAYMENT_REFUNDS") === "true" });
  }
};

const stripeSessions = "https://api.stripe.com/v1/checkout/sessions";
const stripeVersion = "2026-11-18.endive";
const attemptMetadata = "three_acts_attempt_id";
const siteMetadata = "three_acts_site_key";
const sessionId = /^cs_[a-zA-Z0-9_]{1,246}$/;
const sessionPageSize = 100;
const maxSessionPages = 10;
const checkoutEvents = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired"
] as const;
type CheckoutEvent = typeof checkoutEvents[number];

function isCheckoutEvent(value: unknown): value is CheckoutEvent {
  return checkoutEvents.some(type => type === value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isAttemptId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value);
}

function isSiteKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9-]{1,48}\/[a-z0-9-]{1,48}$/.test(value);
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isEpochSeconds(value: unknown): value is number {
  return isAmount(value) && value <= 9_999_999_999;
}

function providerError(): ApiError {
  return new ApiError(503, "payment_provider_unavailable", "Stripe payment could not be confirmed. Retry the same payment attempt.");
}

function webhookError(): ApiError {
  return new ApiError(400, "invalid_payment_webhook", "The payment webhook was not valid.");
}

function parseCheckoutUrl(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  try {
    const url = new URL(input);
    if (url.origin === "https://checkout.stripe.com" && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function isAllowedReturnUrl(input: string, live: boolean): boolean {
  try {
    const url = new URL(input);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    return !url.username && !url.password && (url.protocol === "https:" || (!live && url.protocol === "http:" && loopback));
  } catch {
    return false;
  }
}

function paymentStatus(session: Record<string, unknown>, event?: CheckoutEvent): HostedSession["status"] | undefined {
  if (session.status === "expired" && session.payment_status === "unpaid") {
    if (!event || event === "checkout.session.expired") return "expired";
    return undefined;
  }
  if (session.status === "complete") {
    if (session.payment_status === "paid") {
      if (!event || event === "checkout.session.completed" || event === "checkout.session.async_payment_succeeded") return "paid";
      return undefined;
    }
    if (session.payment_status === "unpaid") {
      if (event === "checkout.session.async_payment_failed") return "failed";
      if (!event || event === "checkout.session.completed") return "pending";
    }
  }
  if (!event && session.status === "open" && session.payment_status === "unpaid") return "pending";
}

function readSession(input: unknown, live: boolean, event?: CheckoutEvent): HostedSession {
  const session = record(input);
  if (!session || session.object !== "checkout.session" || session.mode !== "payment" || session.livemode !== live) {
    throw event ? webhookError() : providerError();
  }
  const metadata = record(session.metadata);
  const attemptId = metadata?.[attemptMetadata];
  const siteKey = metadata?.[siteMetadata];
  const status = paymentStatus(session, event);
  if (!isAttemptId(attemptId) || !isSiteKey(siteKey) || !status ||
      typeof session.id !== "string" || !sessionId.test(session.id) ||
      typeof session.currency !== "string" || !/^[a-z]{3}$/.test(session.currency) || !isAmount(session.amount_total)) {
    throw event ? webhookError() : providerError();
  }

  const result: HostedSession = {
    reference: session.id,
    attemptId,
    siteKey,
    status,
    currency: session.currency,
    amountMinor: session.amount_total
  };
  if (!event && session.status === "open" && session.url != null) {
    const redirectUrl = parseCheckoutUrl(session.url);
    if (!redirectUrl) throw providerError();
    result.redirectUrl = redirectUrl;
  }
  return result;
}

function verifyStripeSignature(raw: Buffer, signature: string, secret: string, now: number): void {
  if (signature.length > 8192) throw webhookError();
  const fields = signature.split(",").map(part => part.trim());
  const timestamps = fields.filter(field => field.startsWith("t="));
  if (timestamps.length !== 1) throw webhookError();
  const timestamp = timestamps[0].slice(2);
  const seconds = Number(timestamp);
  if (!/^\d{1,16}$/.test(timestamp) || !Number.isSafeInteger(seconds) ||
      Math.abs(Math.floor(now / 1000) - seconds) > 300) throw webhookError();

  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest();
  const matches = fields.some(field => /^v1=[0-9a-f]{64}$/i.test(field) &&
    timingSafeEqual(expected, Buffer.from(field.slice(3), "hex")));
  if (!matches) throw webhookError();
}

export function createStripeProvider({ secretKey, webhookSecret, refunds = false, fetcher = fetch, now = Date.now }: StripeOptions) {
  const mode = /^(?:sk|rk)_(test|live)_[a-zA-Z0-9_]+$/.exec(secretKey)?.[1];
  if (!mode) throw new ApiError(503, "payment_provider_unconfigured", "Stripe payment is not configured for this site.");
  const live = mode === "live";

  async function request(
    path: string,
    { body, idempotencyKey, signal = AbortSignal.timeout(10_000) }:
      { body?: URLSearchParams; idempotencyKey?: string; signal?: AbortSignal } = {}
  ): Promise<unknown> {
    const headers = new Headers({
      Accept: "application/json",
      Authorization: `Bearer ${secretKey}`,
      "Stripe-Version": stripeVersion
    });
    if (body) headers.set("Content-Type", "application/x-www-form-urlencoded");
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
    try {
      const response = await fetcher(stripeSessions + path, {
        method: body ? "POST" : "GET",
        headers,
        body,
        redirect: "error",
        signal
      });
      if (!response.ok) throw providerError();
      return await response.json();
    } catch {
      // A failed HTTP response does not establish whether Stripe created the Session.
      throw providerError();
    }
  }

  // Refunds carry a PaymentIntent, not our Checkout Session reference.
  // Resolve the original session using this site's credentials. A shared
  // Stripe account may also process payments unrelated to this storefront.
  async function refundedSession(input: unknown, type: string): Promise<VerifiedEvent | null> {
    const row = record(input);
    if (row?.object !== "refund") throw webhookError();
    const { id, status, amount, currency, payment_intent: intent } = row;
    if (status !== "succeeded" && status !== "failed" && status !== "canceled") return null;
    if (intent === null) return null;
    if (typeof id !== "string" || !/^re_[a-zA-Z0-9_]{1,240}$/.test(id) ||
        typeof intent !== "string" || !/^pi_[a-zA-Z0-9_]{1,240}$/.test(intent) ||
        !isAmount(amount) || typeof currency !== "string" || !/^[a-z]{3}$/.test(currency) ||
        (type === "refund.failed" && status !== "failed")) throw webhookError();
    const query = new URLSearchParams({ payment_intent: intent, limit: "2" });
    const page = record(await request(`?${query}`));
    if (page?.object !== "list" || page.has_more !== false || !Array.isArray(page.data) || page.data.length > 1) throw providerError();
    if (!page.data.length) return null;
    const session = record(page.data[0]);
    if (session?.payment_intent !== intent || session.object !== "checkout.session" || session.livemode !== live) throw providerError();
    const metadata = record(session.metadata);
    if (metadata?.[attemptMetadata] === undefined && metadata?.[siteMetadata] === undefined) return null;
    const paid = readSession(session, live);
    if (paid.status !== "paid" || paid.currency !== currency || amount > paid.amountMinor) throw providerError();
    return { ...paid, refund: { reference: id, amountMinor: amount, status } };
  }

  return {
    id: "stripe",
    mode: live ? "live" : "demo",
    methods: ["card"],
    acceptsAmount,
    minimumAmountMinor: (currency) => minimumMinorAmounts.get(currency),
    validReference: (reference) => sessionId.test(reference),
    credentialFingerprint: createHash("sha256").update("three-acts-stripe-key:").update(secretKey).digest("hex"),

    async start(input: HostedSessionRequest): Promise<HostedSession> {
      const currency = input.currency.toLowerCase();
      if (!isAttemptId(input.attemptId) || !isSiteKey(input.siteKey) || input.paymentMethod !== "card" || !acceptsAmount(currency, input.amountMinor) ||
          !isEpochSeconds(input.expiresAt) || !/^[a-z]{3}$/.test(currency) || !isAllowedReturnUrl(input.successUrl, live) ||
          !isAllowedReturnUrl(input.cancelUrl, live)) {
        throw new ApiError(503, "payment_provider_unconfigured", "Stripe Checkout parameters are not configured for this site.");
      }
      const body = new URLSearchParams({
        mode: "payment",
        ui_mode: "hosted_page",
        expires_at: String(input.expiresAt),
        "payment_method_types[0]": "card",
        "adaptive_pricing[enabled]": "false",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": currency,
        "line_items[0][price_data][unit_amount]": String(input.amountMinor),
        "line_items[0][price_data][product_data][name]": "Order total",
        customer_email: input.email,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        [`metadata[${attemptMetadata}]`]: input.attemptId,
        [`metadata[${siteMetadata}]`]: input.siteKey
      });
      const session = readSession(await request("", { body, idempotencyKey: `three-acts-checkout:${input.attemptId}` }), live);
      if (session.attemptId !== input.attemptId || session.siteKey !== input.siteKey ||
          session.amountMinor !== input.amountMinor || session.currency !== currency ||
          (session.status === "pending" && !session.redirectUrl)) throw providerError();
      return session;
    },

    async retrieve(reference: string): Promise<HostedSession> {
      if (!sessionId.test(reference)) throw new ApiError(400, "invalid_payment_reference", "The payment reference was not valid.");
      const session = readSession(await request(`/${encodeURIComponent(reference)}`), live);
      if (session.reference !== reference) throw providerError();
      return session;
    },

    async findSession({ attemptId, siteKey, createdAfter, createdBefore }): Promise<HostedSession | null> {
      if (!isAttemptId(attemptId) || !isSiteKey(siteKey) ||
          !isEpochSeconds(createdAfter) || !isEpochSeconds(createdBefore) || createdAfter > createdBefore) throw providerError();
      const params = new URLSearchParams({
        "created[gte]": String(createdAfter),
        "created[lte]": String(createdBefore),
        limit: String(sessionPageSize)
      });
      const signal = AbortSignal.timeout(20_000);
      const seen = new Set<string>();
      let match: HostedSession | null = null;
      let lastCreated = createdBefore;

      for (let pageIndex = 0; pageIndex < maxSessionPages; pageIndex++) {
        const page = record(await request(`?${params}`, { signal }));
        if (page?.object !== "list" || typeof page.has_more !== "boolean" ||
            !Array.isArray(page.data) || page.data.length > sessionPageSize) throw providerError();
        let lastId: string | undefined;
        for (const entry of page.data) {
          const row = record(entry);
          if (row?.object !== "checkout.session" || row.livemode !== live || typeof row.id !== "string" ||
              !sessionId.test(row.id) || seen.has(row.id) || !isEpochSeconds(row.created) ||
              row.created < createdAfter || row.created > lastCreated) throw providerError();
          seen.add(row.id);
          lastId = row.id;
          lastCreated = row.created;

          const metadata = row.metadata === null ? {} : record(row.metadata);
          if (!metadata || !Object.values(metadata).every(value => typeof value === "string")) throw providerError();
          const rowAttempt = metadata[attemptMetadata];
          const rowSite = metadata[siteMetadata];
          if (rowAttempt === undefined && rowSite === undefined) continue;
          if (!isAttemptId(rowAttempt) || !isSiteKey(rowSite)) throw providerError();
          if (rowAttempt !== attemptId) continue;
          if (rowSite !== siteKey || match) throw providerError();
          match = readSession(row, live);
        }
        // Check the entire range, even after finding a match, so an
        // ambiguous second session cannot be mistaken for canonical evidence.
        if (!page.has_more) return match;
        if (!lastId) throw providerError();
        params.set("starting_after", lastId);
      }
      throw providerError();
    },

    verifyWebhook(raw: Buffer, signature: string): HostedSession | null | Promise<VerifiedEvent | null> {
      if (!webhookSecret) throw new ApiError(503, "payment_provider_unconfigured", "Stripe webhook verification is not configured for this site.");
      verifyStripeSignature(raw, signature, webhookSecret, now());

      let value: unknown;
      try {
        value = JSON.parse(raw.toString("utf8"));
      } catch {
        throw webhookError();
      }
      const event = record(value);
      if (!event || event.object !== "event" || event.livemode !== live || typeof event.type !== "string") throw webhookError();
      if (refunds && ["refund.created", "refund.updated", "refund.failed"].includes(event.type)) {
        return refundedSession(record(event.data)?.object, event.type);
      }
      if (!isCheckoutEvent(event.type)) return null;
      const session = record(record(event.data)?.object);
      if (!session || session.object !== "checkout.session") throw webhookError();
      const metadata = record(session.metadata);
      // Stripe accounts can also collect payments outside the platform.
      if (metadata?.[attemptMetadata] === undefined && metadata?.[siteMetadata] === undefined) return null;
      return readSession(session, live, event.type);
    }
  } satisfies HostedPaymentProvider;
}
