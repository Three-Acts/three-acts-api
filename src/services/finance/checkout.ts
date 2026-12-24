import { createHash, createHmac, randomUUID } from "node:crypto";
import { formatMoney } from "../../contracts/commerce/presentation.js";
import type { CheckoutRequest, HostedCheckoutResponse, QuoteResponse } from "../../contracts/commerce/api-contract.js";
import type { PaymentAccount, PaymentDescription, PaymentNotice, PaymentReply, WebsitePayment } from "../../contracts/commerce/website-payments.js";
import type { ResolvePaymentResponse } from "../../contracts/site-contract.js";
import type { AuthUser } from "../../domains/auth/index.js";
import { getPaymentProvider } from "../shop/payments.js";
import { ApiError } from "../http.js";
import { isHosted, siteKey, workspaceEnv } from "../workspaces.js";
import {
  alreadyPaid, paymentStore, type AttemptStore, type CheckoutAttempt, type CheckoutPlan, type RefusedPayment
} from "./store.js";
import { guestReceipt } from "./receipt.js";
import {
  accountChanged, isPaymentReference, paymentUnavailable, websiteOrigin, websiteProvider, type HostedPaymentProvider
} from "./website-provider.js";

// One fixed cutoff keeps a repeated start identical and the stock hold bounded.
// Stripe requires at least 30 minutes when creating a new Session.
const creationRetryMs = 10 * 60 * 1000;
const checkoutLifetimeSeconds = 45 * 60;
/**
 * How long after a checkout began money may still arrive for it. Nobody may pay
 * after `expiresAt`, which is 45 minutes. The rest is time for the provider to
 * report the last payment. Only after this does a missing payment prove anything.
 * A provider that still waits for an older payment gets this long from its answer.
 */
const paymentWindowMs = 60 * 60 * 1000;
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

function mismatch(): ApiError {
  return new ApiError(409, "payment_mismatch", "The verified payment did not match this checkout.");
}

/** Test payments are called `demo` in the database. */
const storedModes = { live: "live", test: "demo" } as const;

/** False once the website takes payments with another provider, or has changed between test and live. */
function isSameAccount(attempt: CheckoutAttempt, { provider, mode }: PaymentAccount): boolean {
  return attempt.provider === provider && attempt.mode === storedModes[mode];
}

function requireSameAccount(attempt: CheckoutAttempt, account: PaymentAccount): void {
  if (!isSameAccount(attempt, account)) throw accountChanged(attempt.id);
}

/** Null for a payment that is this attempt's own. */
function refusal(
  attempt: CheckoutAttempt, account: PaymentAccount, payment: WebsitePayment, reference: string | null
): RefusedPayment | null {
  if (!isSameAccount(attempt, account)) return "credentials";
  return payment.attemptId === attempt.id && payment.amountMinor === attempt.amount_minor && payment.currency === attempt.currency &&
    (!reference || payment.reference === reference) ? null : "mismatch";
}

/** Another attempt's payment is no reason to look at this one. */
function concerns(attempt: CheckoutAttempt, payment: WebsitePayment): boolean {
  return payment.attemptId === attempt.id || payment.reference === attempt.provider_reference;
}

/** An attempt that still holds its stock. */
function isOpen({ status }: CheckoutAttempt): boolean {
  return status === "reserved" || status === "pending";
}

/** Closed by hand, while the customer's payment page may still take money. */
function isPayable({ payable_until }: CheckoutAttempt, now: number): boolean {
  return Boolean(payable_until) && Date.parse(payable_until!) > now;
}

function unpaid({ id, status }: CheckoutAttempt): ResolvePaymentResponse {
  if (status !== "failed" && status !== "expired") throw alreadyPaid();
  return { attemptId: id, status };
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

/** Amounts are always sent in hundredths, so a currency without cents would be charged a hundred times over. */
function hasCents(currency: string): boolean {
  return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits === 2;
}

function assertAmount({ currencies }: PaymentDescription, currency: string, amountMinor: number) {
  assertHostedTotal(amountMinor);
  const limits = Object.hasOwn(currencies, currency) && hasCents(currency) ? currencies[currency] : undefined;
  if (limits && amountMinor < limits.min) {
    throw new PaymentBelowMinimum({
      total: formatMoney(amountMinor / 100, currency), minimum: formatMoney(limits.min / 100, currency)
    });
  }
  if (!limits || amountMinor > limits.max) {
    throw new ApiError(400, "invalid_payment_amount", "This payment provider cannot accept the current cart total or currency.");
  }
}

/**
 * Whether checkout goes through the site's website. The alternative is the
 * in-process simulator, which local work uses unless told otherwise.
 */
export function websitePaymentsSelected(): boolean {
  const selected = workspaceEnv("PAYMENT_PROVIDER") ?? (isHosted() ? "website" : "mock");
  if (selected === "website") return true;
  try {
    getPaymentProvider();
  } catch {
    throw paymentUnavailable();
  }
  return false;
}

/** What a shopper can pay with. Any setup problem is one safe category, with the reason in the server's log. */
export async function publicPaymentOptions(currency?: string, total?: number): Promise<QuoteResponse["payment"]> {
  if (!websitePaymentsSelected()) return undefined;
  let description: PaymentDescription;
  try {
    hostedReturnUrls("readiness");
    paymentStore();
    description = await websiteProvider.describe();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 503) throw error;
    if (error.code !== "payment_unavailable") console.warn(`[payments] ${siteKey()}: ${error.code}`);
    throw paymentUnavailable();
  }
  if (currency !== undefined && total !== undefined) assertAmount(description, currency.toLowerCase(), Math.round(total * 100));
  const { provider, methods, mode } = description;
  return { mode: "hosted", provider, methods, ...(mode === "test" ? { testMode: true as const } : {}) };
}

export function hostedReturnUrls(attemptId: string) {
  const origin = websiteOrigin(workspaceEnv("PAYMENT_RETURN_ORIGIN") || undefined);
  if (!origin) {
    throw new ApiError(503, "payment_return_unconfigured", "Configure an approved website return origin for hosted checkout.");
  }
  return {
    successUrl: `${origin}/checkout/complete?attempt=${attemptId}`,
    cancelUrl: `${origin}/checkout?paymentCanceled=1&attempt=${attemptId}`
  };
}

type HostedCheckoutOptions = {
  scope: string;
  store: AttemptStore;
  provider: HostedPaymentProvider;
  now?: () => number;
};

export function createHostedCheckout({ scope, store, provider, now = Date.now }: HostedCheckoutOptions) {
  /**
   * The only way a payment settles an attempt. The reply must come from the
   * provider and mode the attempt was reserved with, and describe its payment.
   * Refused money is left to a person if the attempt has ended by now. The
   * database checks that, because another request may have just ended it.
   */
  async function apply(
    attempt: CheckoutAttempt, { account, payment }: PaymentReply, reference = attempt.provider_reference
  ): Promise<CheckoutAttempt> {
    const issue = refusal(attempt, account, payment, reference);
    if (issue) {
      if (payment.status === "paid" && concerns(attempt, payment)) {
        await store.flag({ ...payment, attemptId: attempt.id, siteKey: scope }, issue);
      }
      throw issue === "credentials" ? accountChanged(attempt.id) : mismatch();
    }
    const { status } = payment;
    const session = { ...payment, siteKey: scope };
    if (status === "pending") return store.recordSession(session, attempt.provider);
    return store.settle({ ...session, status }, attempt.provider).catch(async (error: unknown) => {
      if (status !== "paid" || !(error instanceof ApiError) || error.code !== "payment_conflict") throw error;
      // The provider already used this reference for another attempt.
      await store.flag(session, "mismatch");
      throw mismatch();
    });
  }

  /** Asks for the attempt's payment without knowing its reference. */
  function find({ id, created_at }: CheckoutAttempt) {
    const createdAt = Math.floor(Date.parse(created_at) / 1000);
    return provider.find({
      attemptId: id,
      createdAfter: createdAt - providerClockMarginSecs,
      createdBefore: createdAt + checkoutLifetimeSeconds + providerClockMarginSecs
    });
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
      prepare: (attemptId: string) => Promise<CheckoutPlan>,
      /** Runs only when this would start a new payment, never for a retry of one. */
      admit?: () => Promise<void>
    ): Promise<HostedCheckoutResponse> {
      const key = checkoutKey(idempotencyKey);
      const digest = hash(key);
      const principal = principalFor(user);
      const requestHash = createHmac("sha256", key).update(JSON.stringify({ scope, principal, request })).digest("hex");
      let attempt = await store.getByKey(scope, digest);
      if (!attempt) {
        // Refused, but a request with our key may have stored its attempt meanwhile.
        attempt = await admit?.().then(() => null, async (error: unknown) => {
          const existing = await store.getByKey(scope, digest);
          if (existing) return existing;
          throw error;
        }) ?? null;
      }
      if (!attempt) {
        const description = await provider.describe(true);
        if (!description.methods.includes(request.paymentMethod)) {
          throw new ApiError(400, "unsupported_payment_method", "This payment method is unavailable for this site.");
        }
        const id = randomUUID();
        // A concurrent request with our key may have just taken the final unit
        // or the last use of a code. Its attempt is ours to resume.
        attempt = await prepare(id).then((plan) => {
          assertAmount(description, plan.currency, plan.amountMinor);
          return store.reserve({
            ...plan,
            id, siteKey: scope, provider: description.provider, keyHash: digest, requestHash, principal,
            snapshot: {
              ...plan.snapshot,
              mode: storedModes[description.mode],
              provider: { ...plan.snapshot.provider, credentialFingerprint: description.fingerprint }
            }
          }, user?.scope === "shop" ? user.sessionVersion : undefined);
        }).catch(async (error: unknown) => {
          const existing = await store.getByKey(scope, digest);
          if (existing) return existing;
          throw error;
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
        return publicStatus(await apply(attempt, await provider.retrieve({ attemptId: attempt.id, reference: attempt.provider_reference })));
      }
      if (attempt.status !== "reserved") return publicStatus(attempt);

      const details = attempt.checkout_payload?.provider;
      if (now() - createdAt >= creationRetryMs || !details) {
        // The exact request, site and principal have been verified. Let the
        // original caller recover the status binding even if start was lost.
        throw new ApiError(409, "payment_reconciliation_required", "Check this payment before trying again.", { attemptId: attempt.id });
      }
      const { mode } = attempt;
      if (!mode || !details.credentialFingerprint) {
        throw new ApiError(503, "invalid_payment_attempt_state", "The stored payment attempt could not be resumed.");
      }
      // The website refuses any other account, so a changed key can't take this payment.
      const account: PaymentAccount = {
        provider: attempt.provider, mode: mode === "demo" ? "test" : "live", fingerprint: details.credentialFingerprint
      };
      return publicStatus(await apply(attempt, await provider.start({
        attemptId: attempt.id,
        amountMinor: attempt.amount_minor,
        currency: attempt.currency,
        paymentMethod: request.paymentMethod,
        email: details.email, successUrl: details.successUrl, cancelUrl: details.cancelUrl,
        expiresAt, account
      })));
    },

    /**
     * Looks at a payment the website named. What happened to it comes only from
     * the website's signed answer. `refund_pending` means the refund it named is
     * not final, so there is nothing to store until the provider's next notice.
     */
    async notice({ attemptId, reference, refundReference }: PaymentNotice): Promise<"stored" | "refund_pending"> {
      const attempt = await store.getById(scope, attemptId);
      if (!attempt) missingAttempt();
      if (attempt.provider_reference && attempt.provider_reference !== reference) throw mismatch();
      const reply = await provider.retrieve({ attemptId, reference, ...(refundReference === undefined ? {} : { refundReference }) });
      const settled = await apply(attempt, reply, reference);
      // A late payment has no order to refund. An administrator handles it.
      if (refundReference === undefined || settled.late_payment_at) return "stored";
      const { payment, refund } = reply;
      if (settled.status !== "paid") throw mismatch();
      if (!refund) return "refund_pending";
      if (refund.reference !== refundReference || refund.amountMinor > settled.amount_minor) throw mismatch();
      await store.recordRefund({ ...payment, siteKey: scope }, attempt.provider, refund);
      return "stored";
    },

    async reconcile(attemptId: string, providerReference?: string): Promise<HostedCheckoutResponse> {
      if (providerReference !== undefined && !isPaymentReference(providerReference)) {
        throw new ApiError(400, "invalid_payment_reference", "The payment reference was not valid.");
      }
      const attempt = await store.getById(scope, attemptId);
      if (!attempt) missingAttempt();
      const createdAt = Date.parse(attempt.created_at);
      if (isOpen(attempt) && attempt.mode === "demo" && now() - createdAt >= checkoutLifetimeSeconds * 1000 + paymentWindowMs &&
          (await provider.describe(true)).mode === "live") {
        // The website launched, so its test keys are gone and nobody can answer
        // for this payment. No money can be involved.
        return operatorStatus(await store.releaseTest(attempt));
      }
      const reference = attempt.provider_reference ?? providerReference;
      if (!reference) {
        if (isPayable(attempt, now())) {
          // The page may not exist yet, so a missing payment changes nothing.
          const { account, payment } = await find(attempt);
          return operatorStatus(payment ? await apply(attempt, { account, payment }) : attempt);
        }
        if (attempt.status === "expired") return operatorStatus(attempt);
        if (attempt.status !== "reserved" || !Number.isFinite(createdAt) || now() - createdAt < paymentWindowMs) {
          throw new ApiError(400, "payment_reference_required", "Supply the provider reference, or retry after the discovery window.");
        }
        const { account, payment } = await find(attempt);
        if (payment) return operatorStatus(await apply(attempt, { account, payment }));
        // Only the account that would hold the payment can prove there is none.
        requireSameAccount(attempt, account);
        if (attempt.checkout_payload?.provider.credentialFingerprint !== account.fingerprint) throw accountChanged(attempt.id);
        return operatorStatus(await store.releaseUncreated(attempt));
      }
      if (providerReference && reference !== providerReference) {
        throw new ApiError(409, "payment_mismatch", "The supplied reference did not match this checkout.");
      }
      return operatorStatus(await apply(attempt, await provider.retrieve({ attemptId, reference }), reference));
    },

    /**
     * Ends an open attempt because a person decided so. The website is asked
     * first, and a payment it reports is settled instead. Money it reports that
     * can't be accepted is left to a person. So is a payment that still arrives,
     * which the scheduled check looks for until the provider rules it out or the
     * payment window is over.
     */
    async close(attemptId: string, actor: string): Promise<ResolvePaymentResponse> {
      const attempt = await store.getById(scope, attemptId);
      if (!attempt) missingAttempt();
      if (!isOpen(attempt)) return unpaid(attempt);
      const { provider_reference: reference } = attempt;
      const reply = await (reference ? provider.retrieve({ attemptId, reference }) : find(attempt)).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === "payment_unavailable") return undefined;
        throw error;
      });
      const until = (start: number) => new Date(start + paymentWindowMs).toISOString();
      const payableUntil = until(Date.parse(attempt.created_at));
      if (!reply?.payment || !concerns(attempt, reply.payment)) {
        // An earlier check may have seen a wrong payment. Without an answer now, a person still has to look at it.
        const issue = attempt.recovery_issue === "mismatch" ? "mismatch" : null;
        return unpaid(await store.close(attempt, actor, { reference: null, issue, payableUntil }));
      }
      const { account, payment } = reply;
      const { reference: found, status } = payment;
      let issue = status === "paid" ? refusal(attempt, account, payment, reference) : null;
      if (status === "paid" && !issue) {
        try {
          return unpaid(await apply(attempt, { account, payment }));
        } catch (error) {
          if (!(error instanceof ApiError) || error.code !== "payment_mismatch") throw error;
          issue = "mismatch";
        }
      } else if (issue) {
        await store.flag({ ...payment, attemptId, siteKey: scope }, issue);
      }
      const answered = isSameAccount(attempt, account);
      return unpaid(await store.close(attempt, actor, {
        reference: found, issue,
        // An old payment that the provider still waits for can be paid from now on too.
        payableUntil: !answered ? payableUntil : status === "pending" ? until(now()) : null
      }));
    },

    async handleLatePayment(attemptId: string, actor: string): Promise<ResolvePaymentResponse> {
      return unpaid(await store.handleLatePayment(scope, attemptId, actor));
    }
  };
}

export function hostedCheckout() {
  return createHostedCheckout({ scope: siteKey(), store: paymentStore(), provider: websiteProvider });
}

export async function hostedCheckoutStatus(attemptId: string, user: AuthUser | null, idempotencyKey: unknown) {
  // A status read only needs the database, including during a provider outage
  // or after a site disables new checkouts.
  return getHostedStatus(paymentStore(), siteKey(), attemptId, user, idempotencyKey);
}

export async function getHostedStatus(
  store: AttemptStore, scope: string, attemptId: string, user: AuthUser | null, idempotencyKey: unknown
) {
  const digest = hash(checkoutKey(idempotencyKey));
  const attempt = await store.getById(scope, attemptId);
  if (!attempt || attempt.key_hash !== digest || attempt.principal !== principalFor(user)) missingAttempt();
  const result = publicStatus(attempt);
  if (attempt.principal === "guest" && attempt.status === "paid" && store.receipt) {
    const row = await store.receipt(attempt).catch(() => null);
    result.payment.receipt = row ? guestReceipt(attempt, row) ?? null : null;
  }
  return result;
}
