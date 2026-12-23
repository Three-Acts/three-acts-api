import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import {
  paymentNoticePath, paymentSignatureHeader, signPaymentMessage, verifyPaymentMessage, websitePaymentPaths,
  type FindPaymentRequest, type PaymentAccount, type PaymentDescription, type PaymentNotice, type RetrievePaymentRequest,
  type StartPaymentRequest, type WebsitePayment, type WebsitePaymentError, type WebsiteRefund
} from "../../contracts/commerce/website-payments.js";
import { sampleAgency } from "../../domains/agency/sample.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { ApiError } from "../http.js";
import { withWorkspace } from "../workspaces.js";
import type { AttemptStore, CheckoutAttempt, RefusedPayment } from "./store.js";

/**
 * For tests. A website that takes payments, reached over real loopback HTTP
 * with the real signatures. The test plays the payment provider by changing
 * `payments` and `refunds`.
 */
export const fakeSite = "tenant/shop";
const prefix = "WORKSPACE_TENANT__SITE_SHOP_";
const secret = "fixture-payment-site-secret-of-32-characters";

type Action = keyof typeof websitePaymentPaths;
type Seen = { path: string; body: string; signature: string };
type Sent = { status: number; body: string; signature?: string; headers?: Record<string, string> };

export async function fakeWebsite(t: TestContext, env: Record<string, string> = {}) {
  const payments: WebsitePayment[] = [];
  const website = {
    secret, site: fakeSite,
    account: { provider: "fixture", mode: "test", fingerprint: "original-key" } as PaymentAccount,
    methods: ["card"] as PaymentDescription["methods"],
    currencies: { zar: { min: 50, max: 99_999_999 } } as PaymentDescription["currencies"],
    payments, refunds: [] as WebsiteRefund[],
    /** Every request with a valid signature, in order. */
    calls: [] as { action: Action; input: unknown }[],
    /** Actions that do their work and then lose the connection before replying. */
    lose: new Set<Action>(),
    /** Actions the website refuses with a signed error. */
    refuse: {} as Partial<Record<Action, WebsitePaymentError["error"]["code"]>>,
    /** Runs after a payment is created, before the reply is sent. */
    beforeReply: undefined as (() => Promise<unknown>) | undefined,
    /** Replaces the reply on the wire, after it was signed. */
    tamper: undefined as ((sent: Sent, seen: Seen) => Sent | Promise<Sent>) | undefined
  };

  function answer(action: Action, input: unknown): { status: number; reply: unknown } {
    const error = (status: number, code: WebsitePaymentError["error"]["code"]) => ({ status, reply: { error: { code } } });
    const refused = website.refuse[action];
    if (refused) return error(503, refused);
    const { account, methods, currencies } = website;
    if (action === "describe") return { status: 200, reply: { ...account, methods, currencies } };
    if (action === "start") {
      const { attemptId, amountMinor, currency, account: expected } = input as StartPaymentRequest;
      if (JSON.stringify(expected) !== JSON.stringify(account)) return error(409, "account_changed");
      let payment = payments.find((entry) => entry.attemptId === attemptId);
      if (!payment) {
        payment = {
          attemptId, amountMinor, currency, status: "pending", reference: `pay_${payments.length + 1}`,
          redirectUrl: `https://pay.example.test/${attemptId}`
        };
        payments.push(payment);
      }
      return { status: 200, reply: { account, payment } };
    }
    if (action === "retrieve") {
      const { attemptId, reference, refundReference } = input as RetrievePaymentRequest;
      const payment = payments.find((entry) => entry.reference === reference && entry.attemptId === attemptId);
      const refund = website.refunds.find((entry) => entry.reference === refundReference);
      return payment ? { status: 200, reply: { account, payment, ...(refund ? { refund } : {}) } } : error(503, "provider_unavailable");
    }
    const { attemptId } = input as FindPaymentRequest;
    return { status: 200, reply: { account, payment: payments.find((entry) => entry.attemptId === attemptId) ?? null } };
  }

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const path = request.url ?? "";
    const action = (Object.keys(websitePaymentPaths) as Action[]).find((name) => websitePaymentPaths[name] === path);
    const signature = String(request.headers[paymentSignatureHeader] ?? "");
    let sent: Sent = { status: 401, body: '{"error":{"code":"invalid_signature"}}' };
    if (action && request.method === "POST" &&
        await verifyPaymentMessage(website.secret, { kind: "api", path, site: website.site, body }, signature)) {
      const input: unknown = JSON.parse(body);
      website.calls.push({ action, input });
      const { status, reply } = answer(action, input);
      await website.beforeReply?.();
      if (website.lose.has(action)) return request.socket.destroy();
      const text = JSON.stringify(reply);
      sent = {
        status, body: text,
        signature: await signPaymentMessage(website.secret, { kind: "reply", request: signature, status, site: website.site, body: text })
      };
    }
    if (website.tamper) sent = await website.tamper(sent, { path, body, signature });
    response.writeHead(sent.status, {
      "Content-Type": "application/json", ...(sent.signature ? { [paymentSignatureHeader]: sent.signature } : {}), ...sent.headers
    });
    response.end(sent.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const previous = process.env;
  process.env = {
    NODE_ENV: "test",
    CMS_WORKSPACES: JSON.stringify([{ slug: "tenant", name: "Tenant", members: [], sites: [{ slug: "shop", name: "Shop", siteUrl: origin }] }]),
    [prefix + "PAYMENT_SITE_SECRET"]: secret, [prefix + "PAYMENT_PROVIDER"]: "website",
    [prefix + "SUPABASE_URL"]: "https://database.example.test", [prefix + "SUPABASE_SERVICE_ROLE_KEY"]: "fixture-only", ...env
  };
  // The reason behind each refusal is logged, never returned.
  const logs = t.mock.method(console, "warn", () => undefined);
  t.after(async () => {
    process.env = previous;
    setAgencyStoreForTests(undefined);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return Object.assign(website, {
    origin, prefix,
    inputs: <T>(action: Action) => website.calls.filter((call) => call.action === action).map(({ input }) => input as T),
    /** A notice as the website signs it. */
    async notice(notice: PaymentNotice, message: { site?: string; path?: string; kind?: "api" } = {}, signedWith = website.secret, now = Date.now()) {
      const body = JSON.stringify(notice);
      const signed = { kind: "website" as const, path: paymentNoticePath, site: website.site, body, ...message };
      return { body, signature: await signPaymentMessage(signedWith, signed, now) };
    },
    logged: () => logs.mock.calls.map(({ arguments: [line] }) => String(line)),
    /** Moves the directory to the agency store, with this site archived. Its database and keys stay the same. */
    archive() {
      const [{ sites: [site], ...tenant }] = JSON.parse(process.env.CMS_WORKSPACES!);
      const at = new Date().toISOString();
      setAgencyStoreForTests(new MemoryAgencyStore({
        ...sampleAgency(),
        workspaces: [{ ...tenant, key: "tenant", createdAt: at, sites: [], archivedSites: [{ site, archivedAt: at, archivedBy: "person" }] }]
      }));
      delete process.env.CMS_WORKSPACES;
      process.env.AGENCY_STORE = "memory";
    },
    /** Runs as a request for the website's site. */
    onSite: async <T>(work: () => T | Promise<T>): Promise<T> =>
      withWorkspace({ headers: { "x-workspace": "tenant", "x-site": "shop" } }, true, work)
  });
}

/** One checkout attempt, with the rules the database functions keep. */
export function memoryAttempts(createdAt = () => new Date().toISOString()) {
  let attempt: CheckoutAttempt | null = null;
  const counts = { reserved: 0, settled: 0, released: 0, late: 0, refunds: 0 };
  const closedBy: string[] = [];
  /** The amounts of refused payments, as they were reported. */
  const reported: { amountMinor: number; currency: string; issue: RefusedPayment }[] = [];
  /** What a person still has to look at. */
  let issue: RefusedPayment | "late_payment" | null = null;
  let handled = false;
  /** References that belong to other attempts. */
  const taken = new Set<string>();
  const free = (reference: string | null) => reference !== null && taken.has(reference) ? null : reference;
  const conflict = () => new ApiError(409, "payment_conflict", "Payment could not be applied to this checkout.");
  function current(): CheckoutAttempt {
    if (!attempt) throw new Error("No attempt was reserved.");
    return attempt;
  }
  function flag(reference: string | null, next: NonNullable<typeof issue>): CheckoutAttempt {
    const row = current();
    const ended = row.status === "failed" || row.status === "expired";
    if (!ended || handled || issue === next || (issue && next !== "late_payment")) return row;
    if (!issue) counts.late++;
    issue = next;
    return (attempt = { ...row, provider_reference: row.provider_reference ?? free(reference), late_payment_at: row.late_payment_at ?? createdAt(), payable_until: null });
  }
  function settle(status: "paid" | "failed" | "expired", reference: string | null): CheckoutAttempt {
    const row = current();
    if (reference !== null && taken.has(reference)) throw conflict();
    if (row.status === "paid") {
      if (status !== "paid") throw conflict();
      return row;
    }
    if (row.status !== "reserved" && row.status !== "pending") {
      return status === "paid" ? flag(reference, "late_payment") : (attempt = { ...row, payable_until: null });
    }
    counts[status === "paid" ? "settled" : "released"]++;
    return (attempt = { ...row, status, provider_reference: reference, redirect_url: null, checkout_payload: null });
  }
  const store: AttemptStore = {
    async getByKey(site, digest) { return attempt?.site_key === site && attempt.key_hash === digest ? attempt : null; },
    async getById(site, id) { return attempt?.site_key === site && attempt.id === id ? attempt : null; },
    async reserve(input) {
      if (attempt) throw new Error("Checkout reserved twice.");
      counts.reserved++;
      return (attempt = {
        id: input.id, site_key: input.siteKey, provider: input.provider, mode: input.snapshot.mode, key_hash: input.keyHash,
        request_hash: input.requestHash, principal: input.principal, amount_minor: input.amountMinor, currency: input.currency,
        status: "reserved", provider_reference: null, redirect_url: null, order_number: input.orderNumber,
        checkout_payload: input.snapshot, created_at: createdAt()
      });
    },
    async recordSession(session) {
      const row = current();
      if (row.status !== "reserved" && row.status !== "pending") return row;
      return (attempt = { ...row, status: "pending", provider_reference: session.reference, redirect_url: session.redirectUrl ?? row.redirect_url });
    },
    async releaseUncreated() { return settle("expired", null); },
    async releaseTest(row) { return settle("expired", row.provider_reference); },
    async close(row, actor, found) {
      closedBy.push(actor);
      settle("expired", row.provider_reference ?? free(found.reference));
      attempt = { ...current(), payable_until: found.payableUntil };
      return found.issue ? flag(found.reference, found.issue) : attempt;
    },
    async flag({ reference, amountMinor, currency }, refused) {
      reported.push({ amountMinor, currency, issue: refused });
      flag(reference, refused);
    },
    async handleLatePayment() {
      handled = true;
      issue = null;
      return current();
    },
    async settle(session) { return settle(session.status, session.reference); },
    async recordRefund(_session, _provider, refund) {
      counts.refunds++;
      return (attempt = { ...current(), refunded_minor: refund.amountMinor });
    }
  };
  return { store, counts, closedBy, reported, taken, current, issue: () => issue };
}
