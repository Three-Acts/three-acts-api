import assert from "node:assert/strict";
import test from "node:test";
import {
  maxPaymentMessageBytes, paymentSignatureHeader, signPaymentMessage, type PaymentMessage
} from "../../contracts/commerce/website-payments.js";
import { getPaymentProvider } from "../shop/payments.js";
import { withWorkspace } from "../workspaces.js";
import { publicPaymentOptions, websitePaymentsSelected } from "./checkout.js";
import { fakeSite, fakeWebsite } from "./fake-website.js";
import { websiteOrigin, websiteProvider } from "./website-provider.js";

const attemptId = "6cf88ea9-31ed-4186-b023-677ac4b99955";
const unavailable = { status: 503, code: "payment_unavailable", message: "Online payment is currently unavailable." };
const pending = {
  attemptId, reference: "pay_1", status: "pending" as const, amountMinor: 500, currency: "zar", redirectUrl: "https://pay.example.test/1"
};

type Website = Awaited<ReturnType<typeof fakeWebsite>>;
const retrieve = (website: Website, reference = "pay_1", refundReference?: string) => website.onSite(() =>
  websiteProvider.retrieve({ attemptId, reference, ...(refundReference ? { refundReference } : {}) }));

test("a signed request gets a signed reply, and the key is never sent or logged", async (t) => {
  const website = await fakeWebsite(t);
  website.payments.push(pending);
  const seen: string[] = [];
  website.tamper = (sent, request) => {
    seen.push(JSON.stringify(request));
    return sent;
  };
  assert.deepEqual(await retrieve(website), { account: website.account, payment: pending });
  assert.deepEqual(await website.onSite(() => websiteProvider.find({ attemptId, createdAfter: 1, createdBefore: 2 })),
    { account: website.account, payment: pending });
  await assert.rejects(retrieve(website, "pay_2"), unavailable);
  assert.deepEqual(website.logged(), ["[payments] tenant/shop retrieve: HTTP 503 provider_unavailable"]);
  assert.equal(seen.length, 3);
  assert.doesNotMatch(seen.join() + website.logged().join(), new RegExp(website.secret));
});

test("a request signed with another key or for another site is refused by the website", async (t) => {
  const website = await fakeWebsite(t);
  website.payments.push(pending);
  website.secret = "another-payment-site-secret-of-32-characters";
  await assert.rejects(retrieve(website), unavailable);
  website.secret = process.env[website.prefix + "PAYMENT_SITE_SECRET"]!;
  website.site = "tenant/main";
  await assert.rejects(retrieve(website), unavailable);
  assert.equal(website.calls.length, 0);
});

test("only a fresh reply signed for this exact request is used", async (t) => {
  const website = await fakeWebsite(t);
  website.payments.push(pending);
  const paid = JSON.stringify({ account: website.account, payment: { ...pending, status: "paid", redirectUrl: undefined } });
  const signed = async (message: Partial<Extract<PaymentMessage, { kind: "reply" }>>, request: string, secret = website.secret, now = Date.now()) => ({
    status: 200, body: paid,
    signature: await signPaymentMessage(secret, { kind: "reply", request, status: 200, site: fakeSite, body: paid, ...message }, now)
  });
  website.tamper = async (_sent, { signature }) => signed({}, signature);
  assert.equal((await retrieve(website)).payment.status, "paid", "the forged replies below differ in one way only");

  let earlier = "";
  website.tamper = (sent, { signature }) => {
    earlier = signature;
    return sent;
  };
  await assert.rejects(retrieve(website, "pay_2"), unavailable);
  const forged: Record<string, NonNullable<Website["tamper"]>> = {
    "no signature": () => ({ status: 200, body: paid }),
    "a changed body": (sent) => ({ ...sent, body: sent.body.replace("pending", "paid") }),
    "a changed status": (sent) => ({ ...sent, status: 201 }),
    "another key": (_, { signature }) => signed({}, signature, "another-payment-site-secret-of-32-characters"),
    "another site": (_, { signature }) => signed({ site: "tenant/main" }, signature),
    "an earlier request": () => signed({}, earlier),
    "an old signature": (_, { signature }) => signed({}, signature, website.secret, Date.now() - 301_000),
    "the API's own request sent back": (_, { body, signature }) => ({ status: 200, body, signature }),
    "a request signature over the reply": async (_, { path }) => ({
      status: 200, body: paid, signature: await signPaymentMessage(website.secret, { kind: "website", path, site: fakeSite, body: paid })
    })
  };
  for (const [name, tamper] of Object.entries(forged)) {
    website.tamper = tamper;
    await assert.rejects(retrieve(website), unavailable, name);
  }
});

test("a signed reply still has to have a usable shape", async (t) => {
  const website = await fakeWebsite(t);
  const reply = (body: unknown) => {
    website.tamper = async (_sent, { signature: request }) => {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      return { status: 200, body: text, signature: await signPaymentMessage(website.secret, { kind: "reply", request, status: 200, site: fakeSite, body: text }) };
    };
  };
  const { account } = website;
  const settled = { ...pending, status: "paid", redirectUrl: undefined };
  const payments: object[] = [
    { ...settled, amountMinor: "500" }, { ...settled, amountMinor: 0 }, { ...settled, amountMinor: 1.5 }, { ...settled, currency: "ZAR" },
    { ...settled, status: "succeeded" }, { ...settled, reference: "" }, { ...settled, reference: "a b" }, { ...settled, reference: "x".repeat(256) },
    { ...settled, attemptId: undefined }, { ...settled, redirectUrl: pending.redirectUrl },
    ...["http://pay.example.test", "javascript:alert(1)", "https://user:secret@pay.example.test", 5].map((redirectUrl) => ({ ...pending, redirectUrl }))
  ];
  const accounts = [undefined, { ...account, mode: "demo" }, { ...account, provider: "Fixture" }, { ...account, fingerprint: "" }];
  for (const body of [
    "", "null", "[]", {}, { account }, { payment: settled }, ...payments.map((payment) => ({ account, payment })),
    ...accounts.map((other) => ({ account: other, payment: settled })),
    { account, payment: settled, refund: { reference: "re_1", amountMinor: -1, status: "succeeded" } },
    { account, payment: settled, refund: { reference: "re_1", amountMinor: 1, status: "pending" } }
  ]) {
    reply(body);
    await assert.rejects(retrieve(website), unavailable, JSON.stringify(body));
  }
  // Leaving the payment out is not proof that there is none.
  reply({ account });
  await assert.rejects(website.onSite(() => websiteProvider.find({ attemptId, createdAfter: 1, createdBefore: 2 })), unavailable);
  reply({ account, payment: null });
  assert.equal((await website.onSite(() => websiteProvider.find({ attemptId, createdAfter: 1, createdBefore: 2 }))).payment, null);

  const description = { ...account, methods: ["card"], currencies: { zar: { min: 1, max: 5 } } };
  for (const change of [
    { methods: [] }, { methods: ["cash"] }, { methods: "card" }, { currencies: [] }, { currencies: { ZAR: { min: 1, max: 5 } } },
    { currencies: { zar: { min: 5, max: 1 } } }, { currencies: { zar: { min: 0, max: 5 } } }, { currencies: { zar: null } }, { mode: "demo" }
  ]) {
    reply({ ...description, ...change });
    await assert.rejects(website.onSite(() => websiteProvider.describe(true)), unavailable, JSON.stringify(change));
  }
});

test("a website that is missing, off, slow, redirected or too talkative means payment is unavailable", async (t) => {
  const website = await fakeWebsite(t);
  const limits: number[] = [];
  const { timeout } = AbortSignal;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return timeout.call(AbortSignal, 150);
  });
  const describe = () => website.onSite(() => websiteProvider.describe(true));
  const cases: [string, NonNullable<Website["tamper"]>][] = [
    ["HTTP 404 without a valid signature", () => ({ status: 404, body: "<h1>Not found</h1>" })],
    ["HTTP 302 without a valid signature", () => ({ status: 302, body: "", headers: { Location: website.origin + "/api/payments/describe" } })],
    ["the reply was too large", (sent) => ({ ...sent, body: " ".repeat(maxPaymentMessageBytes + 1) })],
    ["TimeoutError|ABORT_ERR|23", (sent) => new Promise((resolve) => setTimeout(() => resolve(sent), 400))]
  ];
  for (const [reason, tamper] of cases) {
    website.tamper = tamper;
    await assert.rejects(describe(), unavailable, reason);
    assert.match(website.logged().at(-1)!, new RegExp(reason));
  }
  website.tamper = undefined;
  website.refuse = { describe: "payments_off" };
  await assert.rejects(describe(), unavailable);
  assert.match(website.logged().at(-1)!, /HTTP 503 payments_off$/);
  website.lose.add("describe");
  await assert.rejects(describe(), unavailable);
  website.refuse = {};
  for (const work of [
    () => websiteProvider.retrieve({ attemptId, reference: "pay_1" }),
    () => websiteProvider.find({ attemptId, createdAfter: 1, createdBefore: 2 }),
    () => websiteProvider.start({
      attemptId, amountMinor: 500, currency: "zar", paymentMethod: "card", email: "client@example.test", successUrl: "", cancelUrl: "",
      expiresAt: 1, account: website.account
    })
  ]) await website.onSite(work).catch(() => undefined);
  assert.deepEqual([...new Set(limits)], [3_000, 10_000, 25_000, 15_000]);
});

test("the address comes from the site's record and must be public HTTPS once hosted", (t) => {
  const previous = process.env;
  process.env = { NODE_ENV: "test" };
  t.after(() => { process.env = previous; });
  const local = ["http://127.0.0.1:4321", "http://localhost:4321"];
  const refused = [
    undefined, "", "shop.example.com", "http://shop.example.com", "https://shop.example.com/path", "https://user:pass@shop.example.com",
    "https://127.0.0.1", "https://10.0.0.4", "https://192.168.1.4", "https://169.254.169.254", "https://localhost", "https://shop.internal", "ftp://shop.example.com"
  ];
  for (const address of [...local, "https://shop.example.com"]) assert.equal(websiteOrigin(address), address);
  for (const address of refused) assert.equal(websiteOrigin(address), undefined, address);
  process.env.NODE_ENV = "production";
  for (const address of [...local, ...refused]) assert.equal(websiteOrigin(address), undefined, address);
  assert.equal(websiteOrigin("https://shop.example.com"), "https://shop.example.com");
});

test("a site without a key or an address asks nobody", async (t) => {
  const website = await fakeWebsite(t);
  const variable = website.prefix + "PAYMENT_SITE_SECRET";
  for (const value of ["", "too-short"]) {
    process.env[variable] = value;
    await assert.rejects(website.onSite(() => websiteProvider.describe(true)), unavailable);
  }
  assert.match(website.logged().at(-1)!, /PAYMENT_SITE_SECRET is not set/);
  process.env[variable] = website.secret;
  process.env.CMS_WORKSPACES = process.env.CMS_WORKSPACES!.replace(/,"siteUrl":"[^"]+"/, "");
  await assert.rejects(website.onSite(() => websiteProvider.describe(true)), unavailable);
  assert.match(website.logged().at(-1)!, /no usable website address/);
  assert.equal(website.calls.length, 0);
});

test("a quote shows what the website accepts and asks it at most once a minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const website = await fakeWebsite(t);
  const quote = (currency?: string, total?: number) => website.onSite(() => publicPaymentOptions(currency, total));
  const configured = process.env;
  process.env = Object.fromEntries(Object.entries(configured).filter(([name]) => !name.includes("SUPABASE")));
  await assert.rejects(quote(), unavailable);
  assert.match(website.logged().at(-1)!, /payment_store_unavailable/);
  process.env = configured;
  assert.deepEqual(await quote("ZAR", 2), { mode: "hosted", provider: "fixture", methods: ["card"], testMode: true });
  await assert.rejects(quote("ZAR", 0.49), { code: "invalid_payment_amount" });
  await assert.rejects(quote("USD", 2), { code: "invalid_payment_amount" });
  website.account = { ...website.account, mode: "live" };
  t.mock.timers.tick(59_000);
  assert.equal((await quote())?.testMode, true);
  assert.equal(website.calls.length, 1);
  t.mock.timers.tick(1000);
  assert.deepEqual(await quote(), { mode: "hosted", provider: "fixture", methods: ["card"] });
  assert.equal(website.calls.length, 2);
  // A failure is not remembered, and an old answer does not hide it.
  t.mock.timers.tick(60_000);
  website.refuse = { describe: "payments_off" };
  await assert.rejects(quote(), unavailable);
  website.refuse = {};
  assert.ok(await quote());

  process.env[website.prefix + "PAYMENT_RETURN_ORIGIN"] = "https://shop.example.test/path";
  await assert.rejects(quote(), unavailable);
  assert.match(website.logged().at(-1)!, /payment_return_unconfigured/);
});

test("hosted sites use their website, local work uses the simulator, and nothing else is accepted", async (t) => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  const site = {
    CMS_WORKSPACES: JSON.stringify([{ slug: "tenant", name: "Tenant", members: [], sites: [{ slug: "shop", name: "Shop" }] }]),
    WORKSPACE_TENANT__SITE_SHOP_SUPABASE_URL: "https://database.example.test", WORKSPACE_TENANT__SITE_SHOP_SUPABASE_SERVICE_ROLE_KEY: "fixture"
  };
  const selected = async (_name: string, env: Record<string, string>) => {
    process.env = { ...site, ...env };
    return withWorkspace({ headers: { "x-workspace": "tenant", "x-site": "shop" } }, true, () => websitePaymentsSelected());
  };
  const provider = (value: string) => ({ WORKSPACE_TENANT__SITE_SHOP_PAYMENT_PROVIDER: value });
  const demo = { WORKSPACE_TENANT__SITE_SHOP_PAYMENT_MODE: "demo" };
  const production = { NODE_ENV: "production", VERCEL_ENV: "production" };
  const preview = { NODE_ENV: "production", VERCEL_ENV: "preview" };
  assert.equal(await selected("local", { NODE_ENV: "test" }), false);
  assert.equal(await selected("local end to end", { NODE_ENV: "test", ...provider("website") }), true);
  assert.equal(await selected("production", production), true);
  assert.equal(await selected("preview", preview), true);
  assert.equal(await selected("preview simulator", { ...preview, ...demo, ...provider("mock") }), false);
  for (const env of [
    { ...production, ...provider("mock") }, { ...production, ...demo, ...provider("mock") }, { ...preview, ...provider("mock") },
    { ...production, ...provider("stripe") }, { NODE_ENV: "test", ...provider("stripe") }
  ]) await assert.rejects(selected("refused", env), unavailable, JSON.stringify(env));
  process.env = { NODE_ENV: "production" };
  assert.throws(() => getPaymentProvider(), { status: 503, code: "payment_unconfigured" });
});

test("the signature header the API sends is the one the website reads", () => {
  assert.equal(paymentSignatureHeader, paymentSignatureHeader.toLowerCase(), "Node lowercases incoming header names");
});
