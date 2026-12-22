import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { Session } from "../domains/auth/index.js";
import { cloneSeedCollections } from "../domains/cms-schema/seed/index.js";
import signIn from "../routes/auth/sign-in.js";
import signUp from "../routes/auth/sign-up.js";
import account from "../routes/auth/account.js";
import session from "../routes/auth/session.js";
import passwordReset from "../routes/auth/password-reset.js";
import collections from "../routes/cms/collections.js";
import cmsRecords from "../routes/cms/collections/[collectionId]/records.js";
import cmsPeople from "../routes/cms/people.js";
import form from "../routes/forms/submit.js";
import publicRecords from "../routes/content/collections/[collectionId]/records.js";
import products from "../routes/shop/products.js";
import quote from "../routes/shop/quote.js";
import checkout from "../routes/shop/checkout.js";
import orders from "../routes/shop/orders.js";
import features from "../routes/site/features.js";
import { MemoryIdentityStore, setIdentityStoreForTests } from "./auth/identity-store.js";
import { MemoryDataStore } from "./cms/memory-store.js";
import { setDataStoreForTests } from "./cms/resolve-store.js";
import type { ApiHandler, ApiResponse } from "./http.js";

function configure(t: TestContext, values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  setIdentityStoreForTests(new MemoryIdentityStore());
  t.after(() => {
    setDataStoreForTests(undefined);
    setIdentityStoreForTests(undefined);
  });
}

type Input = {
  method?: string;
  site?: string;
  workspace?: string;
  token?: string;
  collectionId?: string;
  body?: unknown;
};

async function request<T>(handler: ApiHandler, input: Input = {}) {
  const headers = new Headers();
  let status: number | undefined;
  let payload: ApiResponse<T> | undefined;
  const response = {
    setHeader: (name: string, value: string) => headers.set(name, value),
    status(code: number) {
      status = code;
      return this;
    },
    json(body: ApiResponse<T>) {
      payload = body;
      return this;
    }
  };
  await handler({
    method: input.method ?? "GET",
    query: { collectionId: input.collectionId },
    headers: {
      "x-workspace": input.workspace,
      "x-site": input.site,
      authorization: input.token ? `Bearer ${input.token}` : undefined
    },
    body: input.body
  } as unknown as VercelRequest, response as unknown as VercelResponse);
  return { status, headers, payload };
}

function result<T>(response: Awaited<ReturnType<typeof request<T>>>): T {
  assert.equal(response.status, 200, JSON.stringify(response.payload));
  assert.ok(response.payload?.ok);
  return response.payload.data;
}

function denied(response: Awaited<ReturnType<typeof request>>, status = 404, code = "feature_disabled") {
  assert.equal(response.status, status, JSON.stringify(response.payload));
  assert.equal(response.payload?.ok, false);
  assert.equal(response.payload.error.code, code);
  assert.equal(response.headers.get("cache-control"), "no-store");
}

test("configured sites expose only their features over public and editor routes", async (t) => {
  const workspace = "features-test";
  const email = "editor@example.com";
  const site = { workspace, site: "landing" };
  configure(t, {
    NODE_ENV: "test",
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    AUTH_SECRET: "fixtures-only",
    AGENCY_STORE: undefined,
    AGENCY_SUPABASE_URL: undefined,
    CMS_WORKSPACES: JSON.stringify([{
      slug: workspace,
      name: "Capabilities fixture",
      members: [email],
      sites: [{ slug: "main", name: "Full store" }, { slug: "landing", name: "Marketing" }, { slug: "portal", name: "Accounts only" }]
    }]),
    CMS_AUTH_MODE: "env",
    CMS_EDITORS: `${email}:fixture-pass`,
    WORKSPACE_FEATURES_TEST_PLATFORM_FEATURES: undefined,
    WORKSPACE_FEATURES_TEST__SITE_LANDING_PLATFORM_FEATURES: "forms, forms,",
    WORKSPACE_FEATURES_TEST__SITE_LANDING_FORM_RESPONDERS: email,
    WORKSPACE_FEATURES_TEST__SITE_PORTAL_PLATFORM_FEATURES: "auth"
  });

  const checks = await Promise.all([
    request<{ features: string[] }>(features, site),
    request<{ features: string[] }>(features, { workspace }),
    request<{ features: string[] }>(features, { workspace, site: "portal" })
  ]);
  assert.deepEqual(checks.map(result), [
    { features: ["forms"], managesAnalytics: false }, { features: ["auth", "commerce", "forms", "order-history"] }, { features: ["auth"], managesAnalytics: false }
  ]);

  const { token } = result(await request<Session>(signIn, {
    method: "POST", body: { scope: "cms", email, password: "fixture-pass" }
  }));
  assert.equal((await request(collections, site)).status, 401);
  const visible = result(await request<Array<{ id: string }>>(collections, { ...site, token })).map(({ id }) => id);
  assert.ok(visible.includes("articles"));
  assert.ok(visible.includes("form-submissions"));
  const main = result(await request<Array<{ id: string }>>(collections, { workspace, token }));
  assert.ok(main.some(({ id }) => id === "articles"));
  assert.ok(!main.some(({ id }) => id === "form-submissions"), "the landing site's responder does not read the main inbox");
  for (const id of ["products", "product-categories", "product-reviews", "orders", "discount-codes", "customers"]) {
    assert.ok(!visible.includes(id), id);
  }
  const testimonialFields = async (scope: typeof site | { workspace: string }) => result(
    await request<Array<{ id: string; fields: Array<{ key: string }> }>>(collections, { ...scope, token })
  ).find(({ id }) => id === "testimonials")!.fields.map(({ key }) => key);
  const withShop = await testimonialFields({ workspace });
  assert.ok(withShop.includes("product"));
  assert.deepEqual(await testimonialFields(site), withShop.filter((key) => key !== "product"));
  const portal = result(await request<Array<{ id: string }>>(collections, { workspace, site: "portal", token })).map(({ id }) => id);
  assert.ok(portal.includes("customers"));
  assert.ok(!portal.includes("orders"));
  assert.ok(!portal.includes("form-submissions"));

  for (const method of ["GET", "POST"]) {
    denied(await request(cmsRecords, { ...site, token, method, collectionId: "products" }));
  }
  denied(await request(cmsPeople, { ...site, token }));
  denied(await request(publicRecords, { ...site, collectionId: "products" }));
  assert.equal((await request(publicRecords, { ...site, collectionId: "articles" })).status, 200);
  assert.equal((await request(publicRecords, { workspace, collectionId: "products" })).status, 200);
  denied(await request(form, { workspace, site: "portal", method: "POST" }));
  assert.equal((await request(form, { ...site, method: "POST", body: { form: "newsletter", email: "test@example.com" } })).status, 201);

  const disabled = await Promise.all([
    request(products, site),
    request(quote, { ...site, method: "POST" }),
    request(checkout, { ...site, method: "POST" }),
    request(orders, site),
    request(signUp, { ...site, method: "POST" }),
    request(signIn, { ...site, method: "POST", body: { scope: "other", email, password: "fixture-pass" } }),
    request(account, site),
    request(passwordReset, { ...site, method: "POST" })
  ]);
  disabled.forEach((response) => denied(response));
});

test("disabling shopper auth invalidates its session while commerce supports guests", async (t) => {
  configure(t, {
    NODE_ENV: "test",
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    AUTH_SECRET: "fixture-shop-session",
    AGENCY_STORE: undefined,
    AGENCY_SUPABASE_URL: undefined,
    CMS_WORKSPACES: undefined,
    PLATFORM_FEATURES: undefined,
    CMS_DATA_BACKEND: "memory",
    PUBLISH_TOKEN: undefined
  });
  const signed = await request<Session>(signUp, {
    method: "POST",
    body: { name: "Customer", email: "features-shopper@example.com", password: "features-shopper-password" }
  });
  assert.equal(signed.status, 200, JSON.stringify(signed.payload));
  assert.ok(signed.payload?.ok);
  const { token } = signed.payload.data;
  process.env.PLATFORM_FEATURES = "commerce";

  assert.deepEqual(result(await request(session, { token })), { user: null });
  denied(await request(orders, { token }));
  assert.equal((await request(collections, { token })).status, 401);
  assert.equal((await request(products)).status, 200);
  assert.ok(result(await request<Array<{ id: string }>>(collections)).some(({ id }) => id === "customers"));

  process.env.PLATFORM_FEATURES = "";
  assert.deepEqual(result(await request(features)), { features: [], managesAnalytics: false });
  denied(await request(products));
  process.env.PLATFORM_FEATURES = "marketnig";
  denied(await request(features), 503, "features_unconfigured");
  denied(await request(products), 503, "features_unconfigured");
});
