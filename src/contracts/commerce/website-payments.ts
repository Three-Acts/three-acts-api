import type { PaymentMethod } from "./models.js";

/**
 * Messages between the platform API and a website that takes its own payments.
 * The website holds the payment provider's keys. The API holds the order, the
 * stock and the amount, and settles only on what the website's `retrieve` or
 * `find` returns. Both sides sign with the website's `PAYMENT_SITE_SECRET`.
 */
export const paymentSignatureHeader = "x-three-acts-signature";
export const paymentSignatureTolerance = 300;
export const maxPaymentMessageBytes = 64 * 1024;

export const websitePaymentPaths = {
  describe: "/api/payments/describe",
  start: "/api/payments/start",
  retrieve: "/api/payments/retrieve",
  find: "/api/payments/find",
  /** The provider calls this one. It carries the provider's own signature. */
  webhook: "/api/payments/webhook"
} as const;
/** On the platform API, with the usual `X-Workspace` and `X-Site` headers. */
export const paymentNoticePath = "/api/finance/payments/notice";

export type PaymentMode = "live" | "test";

/** The account a payment belongs to. `fingerprint` identifies the key without revealing it. */
export type PaymentAccount = { provider: string; mode: PaymentMode; fingerprint: string };

export type PaymentDescription = PaymentAccount & {
  methods: PaymentMethod[];
  /** Lowercase ISO codes, with inclusive limits in minor units. */
  currencies: Record<string, { min: number; max: number }>;
};

export type StartPaymentRequest = {
  attemptId: string;
  amountMinor: number;
  currency: string;
  paymentMethod: PaymentMethod;
  email: string;
  successUrl: string;
  cancelUrl: string;
  /** Epoch seconds. Nobody may pay after this. */
  expiresAt: number;
  /** The website refuses to start on any other account. */
  account: PaymentAccount;
};

export type WebsitePayment = {
  attemptId: string;
  /** The provider's own ID for the payment. */
  reference: string;
  status: "pending" | "paid" | "failed" | "expired";
  amountMinor: number;
  currency: string;
  /** Where the shopper pays. Only while pending, and always HTTPS. */
  redirectUrl?: string;
};

export type WebsiteRefund = { reference: string; amountMinor: number; status: "succeeded" | "failed" | "canceled" };

export type RetrievePaymentRequest = { attemptId: string; reference: string; refundReference?: string };
/** Epoch seconds. */
export type FindPaymentRequest = { attemptId: string; createdAfter: number; createdBefore: number };

export type PaymentReply = { account: PaymentAccount; payment: WebsitePayment; refund?: WebsiteRefund };
/** `null` only when the provider has proved that no payment exists. */
export type FindPaymentReply = { account: PaymentAccount; payment: WebsitePayment | null };

/** Tells the API to look at a payment. It never says what happened to it. */
export type PaymentNotice = { attemptId: string; reference: string; refundReference?: string };

export type WebsitePaymentError = {
  error: { code: "payments_off" | "account_changed" | "invalid_request" | "invalid_signature" | "provider_unavailable" };
};

/** What a signature covers. A reply is bound to the request it answers. */
export type PaymentMessage =
  | { kind: "api" | "website"; path: string; site: string; body: string }
  | { kind: "reply"; request: string; status: number; site: string; body: string };

const encoder = new TextEncoder();

function signedText(message: PaymentMessage, time: number): Uint8Array<ArrayBuffer> {
  const target = message.kind === "reply" ? `${message.request} ${message.status}` : message.path;
  return encoder.encode(["three-acts-payments-v1", message.kind, time, message.site, target, message.body].join("\n"));
}

function importKey(secret: string, usage: "sign" | "verify") {
  if (secret.length < 32) throw new Error("PAYMENT_SITE_SECRET must have at least 32 characters.");
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** The value of the signature header: `t=<epoch seconds>,v1=<hex>`. */
export async function signPaymentMessage(secret: string, message: PaymentMessage, now = Date.now()): Promise<string> {
  const time = Math.floor(now / 1000);
  const digest = await crypto.subtle.sign("HMAC", await importKey(secret, "sign"), signedText(message, time));
  return `t=${time},v1=${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function verifyPaymentMessage(
  secret: string, message: PaymentMessage, signature: string | null | undefined, now = Date.now()
): Promise<boolean> {
  const [, time, hex] = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(signature ?? "") ?? [];
  if (!time || !hex || Math.abs(Math.floor(now / 1000) - Number(time)) > paymentSignatureTolerance) return false;
  const digest = Uint8Array.from(hex.match(/../g)!, (byte) => Number.parseInt(byte, 16));
  return crypto.subtle.verify("HMAC", await importKey(secret, "verify"), digest, signedText(message, Number(time)));
}
