import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { VercelRequest } from "@vercel/node";
import handler from "../../../api/index.js";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import { hashPassword } from "../../domains/auth/server/index.js";
import { invitationToken, setAgencyStoreForTests } from "../../services/agency/service.js";
import { MemoryAgencyStore } from "../../services/agency/store.js";
import { MemoryIdentityStore, setIdentityStoreForTests } from "../../services/auth/identity-store.js";
import { limitRequest } from "../../services/request-limit.js";
import { validateCheckout } from "../../services/shop/checkout.js";
import { environmentPrefix } from "../../services/workspaces.js";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

const password = "the-right-password";

/** The hosted API with the agency store on, and a limit database that counts like `consume_request_limit`. */
async function hosted(t: TestContext) {
  const original = process.env;
  const hits = new Map<string, number>();
  const attempts: unknown[] = [];
  // Runs when the limit database refuses a request.
  const on: { refused?: () => void } = {};
  const limits = await listen(t, createServer(async (req, res) => {
    // The site's own database, which is only read for payment attempts.
    if (req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(attempts));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { bucket_key, maximum } = JSON.parse(raw) as { bucket_key: string; maximum: number };
    assert.ok(maximum >= 1 && maximum <= 1000, "the database refuses other maximums");
    const count = Math.min((hits.get(bucket_key) ?? 0) + 1, maximum + 1);
    hits.set(bucket_key, count);
    res.setHeader("content-type", "application/json");
    if (count > maximum) on.refused?.();
    res.end(JSON.stringify(count <= maximum));
  }));
  const doc = sampleAgency();
  const owner = doc.people.find(({ id }) => id === SAMPLE_PEOPLE.cameron.id)!;
  owner.passwordHash = await hashPassword(password);
  const workspace = doc.workspaces[0];
  const site = workspace.sites[0];
  const prefix = environmentPrefix(workspace.key, site.slug);
  process.env = {
    VERCEL: "1", NODE_ENV: "production", AUTH_SECRET: "hosted-sign-in-limit-test-secret-long-enough",
    AGENCY_SUPABASE_URL: limits, AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture-agency",
    [prefix + "SUPABASE_URL"]: "https://site.fixture.test", [prefix + "SUPABASE_SERVICE_ROLE_KEY"]: "fixture-site"
  };
  // A hosted site's database must be https. Answer it from the fixture.
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string | URL | Request, init?: RequestInit) =>
    send(String(url).replace("https://site.fixture.test", limits), init));
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  setIdentityStoreForTests(new MemoryIdentityStore());
  t.after(() => {
    process.env = original;
    setAgencyStoreForTests(undefined);
    setIdentityStoreForTests(undefined);
  });
  const api = await listen(t, createServer(handler));
  const siteHeaders = { "x-workspace": workspace.key, "x-site": site.slug };
  async function post(path: string, body: unknown, ip: string, headers: Record<string, string> = {}) {
    const response = await fetch(api + path, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-vercel-forwarded-for": ip, ...headers }
    });
    return { status: response.status, body: await response.json() };
  }
  const signIn = async (email: string, attempt: string, ip: string, scope: "cms" | "shop" = "cms") =>
    (await post("/api/auth/sign-in", { email, password: attempt, scope }, ip, scope === "shop" ? siteHeaders : {})).status;
  return { doc, owner, post, signIn, siteHeaders, limitKeys: hits, attempts, scope: `${workspace.key}/${site.slug}`, on };
}

/** How many of `count` attempts were answered rather than refused by a limit. */
async function answered(count: number, attempt: (index: number) => Promise<number>): Promise<number> {
  let allowed = 0;
  for (let index = 0; index < count; index++) if (await attempt(index) !== 429) allowed++;
  return allowed;
}

test("wrong passwords from a stranger's address don't lock the editor out", async (t) => {
  const { owner, signIn } = await hosted(t);
  assert.equal(await answered(40, () => signIn(owner.email, "guess", "203.0.113.5")), 15);
  assert.equal(await signIn(owner.email.toUpperCase(), password, "198.51.100.7"), 200);
});

test("guesses at one account are still capped across many addresses", async (t) => {
  const { owner, signIn } = await hosted(t);
  assert.equal(await answered(200, (index) => signIn(owner.email, "guess", "203.0.113." + Math.floor(index / 15))), 150);
  assert.equal(await signIn(owner.email, password, "198.51.100.7"), 429);
});

test("one address gets 80 attempts, and an IPv6 /64 counts as one address", async (t) => {
  const { signIn } = await hosted(t);
  assert.equal(await answered(100, (index) => signIn(`nobody${index}@example.test`, "guess", "2001:db8:1:2::" + index.toString(16))), 80);
  assert.equal(await signIn("nobody@example.test", "guess", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff"), 429);
  assert.equal(await signIn("nobody@example.test", "guess", "2001:db8:1:3::1"), 401);
  assert.equal(await answered(100, (index) => signIn(`mapped${index}@example.test`, "guess", "::ffff:192.0.2.1")), 80);
  assert.equal(await signIn("nobody@example.test", "guess", "::ffff:192.0.2.2"), 401);
});

test("no crowd of strangers can refuse sign-in to everyone", async (t) => {
  const { owner, signIn } = await hosted(t);
  const warn = t.mock.method(console, "warn", () => {});
  // 14 addresses using their full allowance went past the old agency-wide limit of 1,000.
  for (const scope of ["cms", "shop"] as const) {
    assert.equal(await answered(14 * 80, (index) =>
      signIn(`random${index}@example.test`, "", `203.0.113.${Math.floor(index / 80)}`, scope)), 14 * 80);
  }
  assert.equal(await signIn(owner.email, password, "198.51.100.7"), 200);
  assert.equal(await signIn("shopper@example.test", "guess", "198.51.100.7", "shop"), 401);
  // Passing the old total is noted once per website, without saying who or from where.
  const lines = warn.mock.calls.map(({ arguments: [line] }) => String(line)).filter((line) => line.startsWith("[limits]"));
  assert.equal(lines.length, 2, lines.join("\n"));
  for (const line of lines) assert.doesNotMatch(line, /@|203\.0\.113|random/);
});

test("a reset link works however many bad links strangers have tried", async (t) => {
  const { post, siteHeaders } = await hosted(t);
  for (const [path, headers] of [["/api/auth/editor-password", {}], ["/api/auth/password-reset", siteHeaders]] as const) {
    const send = async (index: number, ip: string) =>
      (await post(path, { token: "bad" + index, password: "long-enough-password" }, ip, headers)).status;
    assert.equal(await answered(14 * 80, (index) => send(index, `203.0.113.${Math.floor(index / 80)}`)), 14 * 80, path);
    assert.notEqual(await send(9999, "198.51.100.7"), 429, path);
  }
});

test("sign-up attempts for an email don't stop its owner elsewhere, and stay capped site-wide", async (t) => {
  const { post, siteHeaders } = await hosted(t);
  const send = async (email: string, ip: string) =>
    (await post("/api/auth/sign-up", { email, name: "x", password: "short" }, ip, siteHeaders)).status;
  assert.equal(await answered(20, () => send("shopper@example.test", "203.0.113.5")), 8);
  assert.notEqual(await send("shopper@example.test", "198.51.100.7"), 429);
  assert.ok(await answered(1100, (index) => send(`new${index}@example.test`, `192.0.2.${Math.floor(index / 80)}`)) <= 1000);
});

test("accepting an invitation has its own allowance, apart from sign-in", async (t) => {
  const { doc, post, signIn } = await hosted(t);
  const invitation = doc.invitations[0];
  const invitee = { email: invitation.email };
  await answered(150, (index) => signIn(invitee.email, "guess", "203.0.113." + Math.floor(index / 15)));
  const accept = await post("/api/auth/invitation",
    { token: invitationToken(invitation), action: "accept", name: "Priya", password: "short" }, "198.51.100.7");
  assert.equal(accept.status, 422, JSON.stringify(accept.body));
});

test("discount code checks are limited by address", async (t) => {
  const { post, siteHeaders } = await hosted(t);
  const send = async (ip: string) => (await post("/api/shop/discounts/validate", { code: "" }, ip, siteHeaders)).status;
  assert.equal(await answered(100, () => send("203.0.113.5")), 80);
  assert.notEqual(await send("198.51.100.7"), 429);
});

test("an unknown email costs the same password hash as a wrong password", async (t) => {
  const { owner, doc, signIn } = await hosted(t);
  const identities = new MemoryIdentityStore();
  setIdentityStoreForTests(identities);
  const scrypt = t.mock.method(crypto, "scrypt");
  syncBuiltinESMExports();
  t.after(() => { scrypt.mock.restore(); syncBuiltinESMExports(); });
  const work = async (email: string, scope: "cms" | "shop") => {
    const before = scrypt.mock.callCount();
    assert.equal(await signIn(email, "guess", "198.51.100.7", scope), 401);
    return scrypt.mock.calls.slice(before).map(({ arguments: [, , length, options] }) => [length, options]);
  };
  const known = await work(owner.email, "cms");
  assert.equal(known.length, 1);
  assert.deepEqual(await work("nobody@example.test", "cms"), known);
  // Someone with no password, or no access any more, is as quiet about it.
  assert.deepEqual(await work(SAMPLE_PEOPLE.ama.email, "cms"), known);
  doc.people.push({ id: "person-gone", email: "gone@example.test", name: "Gone", createdAt: new Date().toISOString(), passwordHash: owner.passwordHash });
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  assert.deepEqual(await work("gone@example.test", "cms"), known);
  assert.deepEqual(await work("nobody@example.test", "shop"), known);
  // A shopper who hasn't chosen a password yet, invited or disabled, looks the same.
  await identities.create({ email: "invited@example.test", passwordHash: null, customerId: "invited" });
  assert.deepEqual(await work("invited@example.test", "shop"), known);
  const disabled = await identities.create({ email: "disabled@example.test", passwordHash: null, customerId: "disabled" });
  await identities.update(disabled.id, { disabledAt: new Date().toISOString() });
  assert.deepEqual(await work("disabled@example.test", "shop"), known);
});

test("an email holding characters the database can't store is just a wrong login", async (t) => {
  const { post, siteHeaders } = await hosted(t);
  // A real database answers these with an error, so the store must never see them.
  const store = new MemoryIdentityStore();
  store.findByEmail = async (email) => {
    assert.doesNotMatch(email, /[\p{Cc}\p{Cs}]/u);
    return null;
  };
  setIdentityStoreForTests(store);
  for (const email of ["a\u0000b@example.test", "a\ud800@example.test"]) {
    const result = await post("/api/auth/sign-in", { email, password: "guess" }, "198.51.100.7", siteHeaders);
    assert.equal(result.status, 401, JSON.stringify(result.body));
    const signUp = await post("/api/auth/sign-up", { email, name: "x", password: "long-enough" }, "198.51.100.7", siteHeaders);
    assert.equal(signUp.status, 400, JSON.stringify(signUp.body));
  }
  const named = await post("/api/auth/sign-up", { email: "ok@example.test", name: "a\u0000b", password: "long-enough" }, "198.51.100.7", siteHeaders);
  assert.equal(named.status, 400, JSON.stringify(named.body));
});

test("one IPv6 /56 gets one address's guesses at an account", async (t) => {
  const { owner, signIn } = await hosted(t);
  for (const [email, scope] of [[owner.email, "cms"], ["shopper@example.test", "shop"]] as const) {
    assert.equal(await answered(300, (index) => signIn(email, "guess", `2001:db8:0:${index % 10}::1`, scope)), 15, scope);
  }
  assert.equal(await signIn(owner.email, password, "198.51.100.7"), 200);
});

test("an IPv6 /48 has its own allowance beside each /64", async (t) => {
  const { signIn } = await hosted(t);
  assert.equal(await answered(480, (index) => signIn(`n${index}@example.test`, "guess", `2001:db8:7:${Math.floor(index / 80)}::1`)), 400);
  assert.equal(await signIn("nobody@example.test", "guess", "2001:db8:8::1"), 401);
});

test("a request with no usable address gets no extra guesses", async (t) => {
  await hosted(t);
  const request = { headers: {}, socket: {} } as unknown as VercelRequest;
  const send = () => limitRequest(request, "sign-in", "someone@example.test", 15, { agency: true, subjectCeiling: 150, siteWide: false })
    .then(() => 200, (error: { status: number }) => error.status);
  assert.equal(await answered(200, send), 15);
});

test("a stranger's reset requests don't stop the owner's, and mail stays bounded", async (t) => {
  const { post } = await hosted(t);
  Object.assign(process.env, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "fixture", EMAIL_FROM: "Source <source@example.test>", CMS_ORIGIN: "https://cms.example.test" });
  // An unknown address is acknowledged like any other, and sends nothing.
  const send = async (ip: string) => (await post("/api/auth/editor-recovery", { email: "nobody@example.test" }, ip)).status;
  const stranger = await Promise.all(Array.from({ length: 12 }, (_, index) => send(`2001:db8:0:${index % 3}::1`)));
  assert.equal(stranger.filter((status) => status === 200).length, 5);
  assert.equal(await send("198.51.100.7"), 200);
  const many = await Promise.all(Array.from({ length: 12 }, (_, index) => send("192.0.2." + index)));
  assert.equal(many.filter((status) => status === 200).length, 4, "10 in all, across every address");
});

test("only quotes that carry a discount code are limited, and the refusal says what to do", async (t) => {
  const { post, siteHeaders } = await hosted(t);
  const quote = (ip: string, discountCode?: string) => post("/api/shop/quote", { discountCode }, ip, siteHeaders);
  assert.equal(await answered(320, async () => (await quote("203.0.113.5", "GUESS")).status), 300);
  const refused = await quote("203.0.113.5", "GUESS");
  assert.deepEqual([refused.status, refused.body.error.message],
    [429, "Too many discount code checks. Remove the discount code to check out without it, or try again in a few minutes."]);
  // The same address still gets totals without a code, and code checks have their own allowance.
  assert.equal(await answered(320, async () => (await quote("203.0.113.5")).status), 320);
  assert.equal((await post("/api/shop/discounts/validate", { code: "" }, "203.0.113.5", siteHeaders)).status, 400);
});

test("checkout can't be used to guess codes after quotes are refused", async (t) => {
  const { post, siteHeaders, attempts, scope } = await hosted(t);
  const cart = (discountCode?: string) => ({
    lines: [{ slug: "missing", quantity: 1 }], customer: { name: "Sam", email: "sam@example.test" },
    shipping: { name: "Sam", address: "1 Main Road", city: "Cape Town", postalCode: "8001", country: "ZA", method: "domestic" },
    paymentMethod: "card", discountCode
  });
  const key = crypto.randomUUID();
  const order = (ip: string, discountCode?: string) =>
    post("/api/shop/checkout", cart(discountCode), ip, { ...siteHeaders, "idempotency-key": key });
  const open = await order("203.0.113.5", "GUESS");
  assert.notEqual(open.status, 429);
  await answered(320, async () => (await post("/api/shop/quote", { discountCode: "GUESS" }, "203.0.113.5", siteHeaders)).status);
  const refused = await order("203.0.113.5", "GUESS");
  assert.equal(refused.status, 429);
  // A request with the same key may be starting the payment, so trying again comes first.
  assert.match(refused.body.error.message, /Try again\..*remove the code/);
  // Without the code, or from elsewhere, checkout answers as it did before.
  assert.equal((await order("203.0.113.5")).status, open.status);
  assert.equal((await order("198.51.100.7", "GUESS")).status, open.status);
  // A retry of a payment that already started is answered, however many codes were checked.
  attempts.push({
    id: crypto.randomUUID(), status: "paid", order_number: "TA-1", principal: "guest", created_at: new Date().toISOString(),
    request_hash: crypto.createHmac("sha256", key).update(JSON.stringify({ scope, principal: "guest", request: validateCheckout(cart("GUESS")) })).digest("hex")
  });
  const retry = await order("203.0.113.5", "GUESS");
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal(retry.body.data.payment.orderNumber, "TA-1");
});

test("a checkout refused by the limit is answered with the attempt its own key has just made", async (t) => {
  const { post, siteHeaders, attempts, scope, on } = await hosted(t);
  await answered(300, async () => (await post("/api/shop/quote", { discountCode: "GUESS" }, "203.0.113.5", siteHeaders)).status);
  const key = crypto.randomUUID();
  const cart = {
    lines: [{ slug: "missing", quantity: 1 }], customer: { name: "Sam", email: "sam@example.test" },
    shipping: { name: "Sam", address: "1 Main Road", city: "Cape Town", postalCode: "8001", country: "ZA", method: "domestic" },
    paymentMethod: "card", discountCode: "GUESS"
  };
  // Another request with the same key stores its attempt while this one is being counted.
  on.refused = () => attempts.push({
    id: crypto.randomUUID(), status: "paid", order_number: "TA-2", principal: "guest", created_at: new Date().toISOString(),
    request_hash: crypto.createHmac("sha256", key).update(JSON.stringify({ scope, principal: "guest", request: validateCheckout(cart) })).digest("hex")
  });
  const answer = await post("/api/shop/checkout", cart, "203.0.113.5", { ...siteHeaders, "idempotency-key": key });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.data.payment.orderNumber, "TA-2");
});
