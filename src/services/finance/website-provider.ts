import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { PaymentMethod } from "../../contracts/commerce/models.js";
import {
  maxPaymentMessageBytes, paymentSignatureHeader, signPaymentMessage, verifyPaymentMessage, websitePaymentPaths,
  type FindPaymentReply, type FindPaymentRequest, type PaymentAccount, type PaymentDescription, type PaymentReply,
  type RetrievePaymentRequest, type StartPaymentRequest, type WebsitePayment, type WebsiteRefund
} from "../../contracts/commerce/website-payments.js";
import { isPrivateImageHost, publicLookup } from "../cms/service.js";
import { ApiError } from "../http.js";
import { currentSite, isHosted, managedHosting, siteKey, workspaceEnv } from "../workspaces.js";

/** The site's own website, which holds the payment provider's keys. */
export interface HostedPaymentProvider {
  /** Remembered for a minute per site, which is enough for a quote. Ask `fresh` before holding stock. */
  describe(fresh?: boolean): Promise<PaymentDescription>;
  start(input: StartPaymentRequest): Promise<PaymentReply>;
  retrieve(input: RetrievePaymentRequest): Promise<PaymentReply>;
  find(input: FindPaymentRequest): Promise<FindPaymentReply>;
}

type Action = "describe" | "start" | "retrieve" | "find";
const timeLimits: Record<Action, number> = { describe: 3_000, start: 15_000, retrieve: 10_000, find: 25_000 };
const descriptionLifetimeMs = 60_000;
const descriptions = new Map<string, { at: number; description: PaymentDescription }>();
const loopback = ["localhost", "127.0.0.1", "[::1]"];

export function paymentUnavailable(): ApiError {
  return new ApiError(503, "payment_unavailable", "Online payment is currently unavailable.");
}

/** A website's origin, or nothing when it isn't a plain public HTTPS address. Local work may use loopback HTTP. */
export function websiteOrigin(address = currentSite()?.siteUrl ?? managedHosting()?.productionUrl): string | undefined {
  if (!address || !URL.canParse(address)) return undefined;
  const { origin, protocol, hostname } = new URL(address);
  const local = !isHosted() && protocol === "http:" && loopback.includes(hostname);
  return origin === address && (local || (protocol === "https:" && !isPrivateImageHost(hostname))) ? origin : undefined;
}

/** The provider's own ID, as long as the database can store. */
export function isPaymentReference(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,255}$/.test(value);
}

/** Why the website's answer can't be used. The text never contains the answer itself. */
class UnusableAnswer extends Error {}

type Answer = { status: number; signature: string | undefined; body: string };

/** No redirects, and only public addresses at connection time, except for a loopback website in local work. */
async function post(url: URL, body: string, signature: string, limit: number): Promise<Answer> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const options = {
      method: "POST", agent: false, signal: AbortSignal.timeout(limit),
      headers: {
        "Content-Type": "application/json", Accept: "application/json",
        "Content-Length": Buffer.byteLength(body), [paymentSignatureHeader]: signature
      }
    };
    const outgoing = url.protocol === "http:"
      ? httpRequest(url, options, resolve)
      : httpsRequest(url, { ...options, lookup: publicLookup }, resolve);
    outgoing.on("error", reject);
    outgoing.end(body);
  });
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > maxPaymentMessageBytes) throw new UnusableAnswer("the reply was too large");
      chunks.push(chunk);
    }
    const header = response.headers[paymentSignatureHeader];
    return {
      status: response.statusCode ?? 0, signature: typeof header === "string" ? header : undefined,
      body: Buffer.concat(chunks).toString("utf8")
    };
  } finally {
    response.destroy();
  }
}

/** Every failure is one safe category to the caller. The reason goes to the server's log. */
async function ask<T>(action: Action, input: object, read: (value: unknown) => T): Promise<T> {
  const site = siteKey();
  const origin = websiteOrigin();
  const secret = workspaceEnv("PAYMENT_SITE_SECRET")?.trim();
  try {
    if (!origin) throw new UnusableAnswer("the site has no usable website address");
    if (!secret || secret.length < 32) throw new UnusableAnswer("PAYMENT_SITE_SECRET is not set for this site");
    const path = websitePaymentPaths[action];
    const body = JSON.stringify(input);
    const request = await signPaymentMessage(secret, { kind: "api", path, site, body });
    const answer = await post(new URL(path, origin), body, request, timeLimits[action]);
    const { status } = answer;
    if (!await verifyPaymentMessage(secret, { kind: "reply", request, status, site, body: answer.body }, answer.signature)) {
      throw new UnusableAnswer(`HTTP ${status} without a valid signature`);
    }
    const reply: unknown = JSON.parse(answer.body);
    if (status === 200) return read(reply);
    const code = isRecord(reply) && isRecord(reply.error) ? reply.error.code : undefined;
    if (status === 409 && code === "account_changed") throw accountChanged("attemptId" in input ? String(input.attemptId) : undefined);
    throw new UnusableAnswer(`HTTP ${status} ${["payments_off", "invalid_request", "invalid_signature", "provider_unavailable"].find((known) => known === code) ?? ""}`.trim());
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const cause = error as NodeJS.ErrnoException;
    console.warn(`[payments] ${site} ${action}: ${error instanceof UnusableAnswer ? error.message : cause.code ?? cause.name}`);
    throw paymentUnavailable();
  }
}

export function accountChanged(attemptId?: string): ApiError {
  return new ApiError(409, "payment_credentials_changed", "Check this payment before trying again.", attemptId ? { attemptId } : undefined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const methods: readonly PaymentMethod[] = ["card", "eft", "paypal", "apple_pay", "gift_card"];
const isMethod = (value: unknown): value is PaymentMethod => methods.some((method) => method === value);
const currencyCode = /^[a-z]{3}$/;

function readAccount(value: unknown): PaymentAccount {
  if (isRecord(value)) {
    const { provider, mode, fingerprint } = value;
    if (typeof provider === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(provider) && (mode === "live" || mode === "test") &&
        typeof fingerprint === "string" && /^[\x21-\x7e]{1,255}$/.test(fingerprint)) return { provider, mode, fingerprint };
  }
  throw new UnusableAnswer("the reply names no usable account");
}

function readDescription(value: unknown): PaymentDescription {
  const account = readAccount(value);
  const { methods: offered, currencies } = value as Record<string, unknown>;
  if (!Array.isArray(offered) || !offered.length || !offered.every(isMethod) || !isRecord(currencies)) {
    throw new UnusableAnswer("the description lists no usable methods or currencies");
  }
  const limits = Object.entries(currencies).map(([currency, range]) => {
    if (!currencyCode.test(currency) || !isRecord(range) || !isAmount(range.min) || !isAmount(range.max) || range.min > range.max) {
      throw new UnusableAnswer("the description has an unusable currency");
    }
    return [currency, { min: range.min, max: range.max }] as const;
  });
  return { ...account, methods: [...new Set(offered)], currencies: Object.fromEntries(limits) };
}

function isHttps(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, username, password } = new URL(value);
  return protocol === "https:" && !username && !password;
}

function readPayment(value: unknown): WebsitePayment {
  if (!isRecord(value)) throw new UnusableAnswer("the reply has no payment");
  const { attemptId, reference, status, amountMinor, currency, redirectUrl } = value;
  if (typeof attemptId !== "string" || !isPaymentReference(reference) || !isAmount(amountMinor) ||
      typeof currency !== "string" || !currencyCode.test(currency) ||
      (status !== "pending" && status !== "paid" && status !== "failed" && status !== "expired") ||
      (redirectUrl !== undefined && (status !== "pending" || !isHttps(redirectUrl)))) {
    throw new UnusableAnswer("the reply has an unusable payment");
  }
  return { attemptId, reference, status, amountMinor, currency, ...(redirectUrl === undefined ? {} : { redirectUrl }) };
}

function readRefund(value: unknown): WebsiteRefund {
  if (isRecord(value)) {
    const { reference, amountMinor, status } = value;
    if (isPaymentReference(reference) && isAmount(amountMinor) &&
        (status === "succeeded" || status === "failed" || status === "canceled")) return { reference, amountMinor, status };
  }
  throw new UnusableAnswer("the reply has an unusable refund");
}

function readReply(value: unknown): PaymentReply {
  if (!isRecord(value)) throw new UnusableAnswer("the reply is not an object");
  return {
    account: readAccount(value.account), payment: readPayment(value.payment),
    ...(value.refund === undefined ? {} : { refund: readRefund(value.refund) })
  };
}

/** Only an explicit null means that no payment exists. */
function readFound(value: unknown): FindPaymentReply {
  if (!isRecord(value)) throw new UnusableAnswer("the reply is not an object");
  return { account: readAccount(value.account), payment: value.payment === null ? null : readPayment(value.payment) };
}

export const websiteProvider: HostedPaymentProvider = {
  async describe(fresh = false) {
    const key = `${siteKey()} ${websiteOrigin()}`;
    const known = descriptions.get(key);
    if (!fresh && known && Date.now() - known.at < descriptionLifetimeMs) return known.description;
    const description = await ask("describe", {}, readDescription);
    descriptions.set(key, { at: Date.now(), description });
    return description;
  },
  start: (input) => ask("start", input, readReply),
  retrieve: (input) => ask("retrieve", input, readReply),
  find: (input) => ask("find", input, readFound)
};
