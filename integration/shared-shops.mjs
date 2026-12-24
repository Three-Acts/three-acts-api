import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { paymentNoticePath, paymentSignatureHeader, signPaymentMessage, verifyPaymentMessage, websitePaymentPaths } from "../src/contracts/commerce/website-payments.ts";
import { sampleAgency, SAMPLE_PEOPLE } from "../src/domains/agency/sample.ts";
import { signSessionToken } from "../src/domains/auth/server/index.ts";
import { dispatch } from "../src/http/dispatch.ts";
import { updateSystemRecord } from "../src/services/cms/service.ts";
import { unsettledPayments } from "../src/services/finance/unsettled.ts";
import { stageReviewed } from "../src/services/publishing/staging.ts";
import { getServiceClient } from "../src/services/supabase.ts";
import { requestScope, withWorkspace } from "../src/services/workspaces.ts";

// Two shops in one database, through real HTTP requests, the API and SQL.
// Only the PostgREST transport is supplied here. Nothing leaves this machine.
const socket = process.argv[2];
assert.match(socket, /^\/tmp\/source-shared\.[a-zA-Z0-9]+$/);
const query = sql => execFileSync("psql", ["-X", "-qAt", "-h", socket, "-U", "fixture", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "postgres"],
  { input: sql, encoding: "utf8", stdio: "pipe" }).trim();
const literal = value => value == null ? "null" : "'" + String(value).replaceAll("'", "''") + "'";
const realFetch = globalThis.fetch;
const procedures = new Set(["source_cms", "source_forms", "source_history", "source_staging", "source_schema_guard", "source_shop", "source_members", "source_member_reserve", "source_shop_install", "source_shop_publish"]);
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  if (target.hostname === "127.0.0.1") return realFetch(url, init);
  assert.equal(target.origin, "https://shared.invalid");
  const json = result => new Response(result || "null", { headers: { "Content-Type": "application/json" } });
  if (target.pathname === "/rest/v1/agency_documents") {
    if (init.method === "GET") {
      return json(query("select jsonb_agg(jsonb_build_object('version',version,'document',document)) from public.agency_documents where id='agency';"));
    }
    const { version, document } = JSON.parse(init.body);
    return json(query(`update public.agency_documents set document=${literal(JSON.stringify(document))},version=${version}
      where id='agency' and version=${version - 1} returning jsonb_build_array(jsonb_build_object('version',version));`) || "[]");
  }
  const method = target.pathname.split("/").at(-1);
  assert.ok(target.pathname.startsWith("/rest/v1/rpc/") && procedures.has(method), target.pathname);
  const args = Object.entries(JSON.parse(init.body)).map(([name, value]) =>
    `${name}=>${literal(value && typeof value === "object" ? JSON.stringify(value) : value)}`);
  try {
    return json(query(`set role service_role; select to_json(public.${method}(${args.join(",")}));`));
  } catch (error) {
    const [, code, message] = /ERROR:\s+([A-Z0-9]{5}): (.*)/.exec(error.stderr) ?? [];
    // PostgREST reports a missing function with its own code.
    const status = code === "42883" ? 404 : code?.startsWith("PT") ? Number(code.slice(2)) : 400;
    return Response.json({ code: code === "42883" ? "PGRST202" : code ?? "XX000", message: message ?? "Refused" }, { status });
  }
};
Object.assign(process.env, {
  SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture",
  AUTH_SECRET: "fixture-auth-secret", CMS_ORIGIN: "https://source.example.test"
});
process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SHOP_SAVED_CART = "true";

const doc = sampleAgency();
const current = JSON.parse(query("select document from public.agency_documents where id='agency';"));
for (const w of doc.workspaces) {
  for (const site of w.sites) {
    site.collections = current.workspaces.find(x => x.key === w.key)?.sites.find(x => x.slug === site.slug)?.collections;
  }
}
const shopSite = doc.workspaces.find(x => x.key === "cedar-house").sites.find(x => x.slug === "shop");
shopSite.collections = [...shopSite.collections ?? [], { id: "custom-news", label: "News", fields: [] }];
query(`update public.agency_documents set document=${literal(JSON.stringify(doc))}, version=version+1 where id='agency';`);

const server = createServer(dispatch);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const session = person => signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 600 }, process.env.AUTH_SECRET).token;
const owner = session(SAMPLE_PEOPLE.cameron);
const admin = session(SAMPLE_PEOPLE.hannah);
const editor = session(SAMPLE_PEOPLE.daniel);
async function call(method, path, { token, site = "shop", workspace = "cedar-house", body, key, headers, status = 200 } = {}) {
  const response = await realFetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { "Content-Type": "application/json", "x-workspace": workspace, "x-site": site, ...headers,
      ...(token && { Authorization: "Bearer " + token }), ...(key && { "Idempotency-Key": key }) }
  });
  const result = await response.json();
  assert.equal(response.status, status, `${method} ${site} ${path} ${JSON.stringify(result)}`);
  return result.ok ? result.data : result.error;
}
const site = (slug, workspace = "cedar-house") => `/cms/agency/workspaces/${workspace}/sites/${slug}`;
const records = id => `/cms/collections/${id}/records`;
const schemaOf = (slug, workspace = "cedar-house") => query(`select schema_name from source_private.shops where workspace=${literal(workspace)} and site=${literal(slug)};`);
const shops = () => Number(query("select count(*) from source_private.shops;"));
// Every row of one shop, so any change shows.
const contents = shop => query(query(`select string_agg(format('select %L, md5(coalesce(string_agg(t::text,''|'' order by t::text),'''')) from %I.%I t',relname,relnamespace::regnamespace,relname),' union all ' order by relname) from pg_class where relkind='r' and relnamespace=${literal(shop)}::regnamespace;`) + " order by 1;");
const features = ["auth", "commerce", "forms", "order-history"];
/** Every shop that is closed now closed two minutes ago, so the test doesn't have to wait. */
const closedEarlier = () => {
  const document = JSON.parse(query("select document from public.agency_documents where id='agency';"));
  const { sites, archivedSites } = document.workspaces.find(x => x.key === "cedar-house");
  const at = new Date(Date.now() - 2 * 60_000).toISOString();
  for (const entry of archivedSites) entry.archivedAt = at;
  for (const entry of sites) if (entry.shopOffAt) entry.shopOffAt = at;
  query(`update public.agency_documents set document=${literal(JSON.stringify(document))}, version=version+1 where id='agency';`);
};

try {
  // Turning on a shop ---------------------------------------------------------
  const before = shops();
  await call("GET", "/shop/products", { status: 404 });
  await call("PATCH", site("shop") + "/features", { token: editor, body: { features }, status: 403 });
  await call("PATCH", site("shop") + "/features", { token: admin, body: { features: ["everything"] }, status: 422 });
  assert.equal(shops(), before, "a refused request must not create a shop");

  // Without 006 the features stay off, the message says why, and the CMS works.
  query("alter function public.source_shop_install(text,text,text,text) rename to source_shop_install_off;");
  assert.equal((await call("PATCH", site("shop") + "/features", { token: admin, body: { features }, status: 503 })).code, "shops_not_installed");
  assert.deepEqual((await call("GET", site("shop") + "/features", { token: admin })).features, []);
  await call("GET", "/cms/collections", { token: admin });
  query("alter function public.source_shop_install_off(text,text,text,text) rename to source_shop_install;");

  for (const slug of ["shop", "journal"]) {
    assert.deepEqual((await call("PATCH", site(slug) + "/features", { token: admin, body: { features } })).features, features);
  }
  assert.equal(shops(), before + 2);
  const [a, b] = [schemaOf("shop"), schemaOf("journal")];
  assert.notEqual(a, b);
  await call("PATCH", site("shop") + "/features", { token: admin, body: { features } });
  assert.equal(schemaOf("shop"), a, "saving again keeps the shop");
  assert.ok(!JSON.stringify(await call("GET", "/cms/agency/workspaces/cedar-house", { token: admin })).includes(a), "the schema name stays private");

  // Products, content and one publish -------------------------------------------
  const product = { title: "Teapot", slug: "teapot", sku: "TEA-1", price: 25, currency: "USD", inventory: 5, availability: "in_stock", category: "tableware", shortDescription: "Pours well." };
  const made = await call("POST", records("products"), { token: admin, body: { values: product } });
  const twin = await call("POST", records("products"), { token: admin, site: "journal", body: { values: { ...product, title: "Journal teapot", price: 40 } } });
  assert.deepEqual((await call("GET", records("products"), { token: admin })).records.map(({ id }) => id), [made.id]);
  assert.deepEqual((await call("GET", records("products") + "?search=Tea%2C%20%22pot", { token: admin })).records, []);
  assert.equal((await call("GET", records("products") + "?search=teap&sortKey=title&sortDirection=asc&limit=1", { token: admin })).total, 1);
  await call("GET", `${records("products")}/${twin.id}`, { token: admin, status: 404 });
  await call("PUT", `${records("products")}/${twin.id}`, { token: admin, body: { record: { ...twin, values: { ...twin.values, title: "Taken" } }, expectedModifiedAt: twin.modifiedAt }, status: 404 });
  await call("DELETE", `${records("products")}/${twin.id}`, { token: admin, status: 404 });
  const category = { token: admin, body: { values: { name: "Tableware", slug: "tableware" } } };
  const [shelf, twinShelf] = [await call("POST", records("product-categories"), category), await call("POST", records("product-categories"), { ...category, site: "journal" })];
  const article = await call("POST", records("custom-news"), { token: admin, body: { values: { title: "Opening", slug: "opening" } } });

  const queue = async (slug, items) => {
    const reviewed = [];
    for (const [collectionId, id] of items) {
      const [row] = await call("POST", `/cms/collections/${collectionId}/status`, { token: admin, site: slug, body: { recordIds: [id], publishStatus: "queued_to_publish" } });
      reviewed.push({ collectionId, id: row.id, modifiedAt: row.modifiedAt });
    }
    return reviewed;
  };
  const reviewed = await queue("shop", [["product-categories", shelf.id], ["products", made.id], ["custom-news", article.id]]);
  const untouched = contents(b);
  const live = () => query("select revision from source_private.sites where workspace='cedar-house' and slug='shop';");
  const marker = () => query(`select revision from ${a}.cms_publication;`);
  const first = live();

  // Either half being out of date stops both.
  for (const stale of ["products", "custom-news"]) {
    await call("POST", "/cms/publish", { token: admin, status: 409, body: { reviewed: reviewed.map(row =>
      row.collectionId === stale ? { ...row, modifiedAt: "2026-01-01T00:00:00.000Z" } : row) } });
  }
  // A failure after the products have changed undoes them too.
  query("alter function public.source_cms(text,text,text,text,text,jsonb) rename to source_cms_real;" +
    "create function public.source_cms(ws text,website text,actor_id text,session_nonce text,operation text,input jsonb) returns jsonb language plpgsql security definer as " +
    "$$ begin if operation='commit' and (input->>'publish')::boolean then raise exception 'fixture'; end if; return public.source_cms_real(ws,website,actor_id,session_nonce,operation,input); end $$;" +
    "grant execute on function public.source_cms(text,text,text,text,text,jsonb) to service_role;");
  await call("POST", "/cms/publish", { token: admin, body: { reviewed }, status: 503 });
  query("drop function public.source_cms(text,text,text,text,text,jsonb); alter function public.source_cms_real(text,text,text,text,text,jsonb) rename to source_cms;");
  assert.equal(live(), first);
  assert.equal((await call("GET", "/shop/products")).products.length, 0);

  // Staging gets both reviewed drafts and changes nothing live.
  const secrets = ["SHOP", "JOURNAL"].map(name => `WORKSPACE_CEDAR_HOUSE__SITE_${name}_STAGING_CONTENT_SECRET`);
  const secret = "fixture-staging-secret-".padEnd(40, "x");
  for (const name of secrets) process.env[name] = secret;
  const staged = await withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "shop" } }, true, async () => {
    requestScope().editor = { id: SAMPLE_PEOPLE.hannah.id };
    await assert.rejects(stageReviewed(reviewed.map(row => ({ ...row, modifiedAt: "2026-01-01T00:00:00.000Z" }))), { code: "conflict" });
    return stageReviewed(reviewed);
  }, true);
  const stage = slug => call("GET", "/site/staging", { site: slug, headers: { "x-staging-secret": secret } });
  const snapshot = await stage("shop");
  assert.equal(snapshot.revision, staged.revision);
  assert.deepEqual([snapshot.collections.products[0].values.title, snapshot.collections["custom-news"][0].values.title], ["Teapot", "Opening"]);
  assert.ok(!JSON.stringify(await stage("journal")).includes("Teapot"));
  for (const name of secrets) delete process.env[name];
  assert.equal(live(), first);
  assert.equal((await call("GET", "/shop/products")).products.length, 0);

  const published = await call("POST", "/cms/publish", { token: admin, body: { reviewed } });
  assert.equal(published.published, 3);
  assert.deepEqual([live(), marker()], [published.revision, published.revision]);
  assert.equal((await call("GET", "/shop/products")).products[0].title, "Teapot");
  assert.equal((await call("GET", "/content/collections/custom-news/records")).total, 1);
  assert.equal((await call("GET", "/shop/products", { site: "journal" })).products.length, 0);
  assert.equal(contents(b), untouched, "publishing one shop left the other alone");
  // One collection at a time, beside content the earlier suites left in this site's queue.
  for (const [collectionId, id] of [["product-categories", twinShelf.id], ["products", twin.id]]) {
    await call("POST", "/cms/publish", { token: admin, site: "journal", body: { collectionId, reviewed: await queue("journal", [[collectionId, id]]) } });
  }
  assert.equal((await call("GET", "/shop/products/teapot", { site: "journal" })).product.price, 40);
  await call("GET", `${records("products")}/${made.id}/history`, { token: admin });

  // Restoring the website publishes old content under one revision with the shop, and changes nothing it sells.
  const renameTeapot = async title => call("PUT", `${records("products")}/${made.id}`, { token: admin, body: {
    expectedModifiedAt: (await call("GET", `${records("products")}/${made.id}`, { token: admin })).modifiedAt,
    record: { ...made, values: { ...made.values, title }, publishStatus: "draft" }
  } });
  await renameTeapot("Unpublished teapot");
  const catalogue = () => query(`select md5(string_agg(t::text,'' order by id)) from ${a}.products t;`);
  const sold = catalogue();
  const newest = async () => (await call("GET", "/cms/history?limit=2", { token: admin })).versions;
  assert.deepEqual((await newest()).map(({ revision, event, itemCount }) => [revision, event, itemCount]),
    [[published.revision, "production", 1], [staged.revision, "staging", 1]], "products aren't part of a version");
  const news = async () => (await call("GET", "/content/collections/custom-news/records")).records.map(({ values }) => values.title);
  const edited = await call("GET", `${records("custom-news")}/${article.id}`, { token: admin });
  await call("PUT", `${records("custom-news")}/${article.id}`, { token: admin, body: { expectedModifiedAt: edited.modifiedAt,
    record: { ...edited, values: { ...edited.values, title: "Closing" }, publishStatus: "draft" } } });
  const mistake = await call("POST", "/cms/publish", { token: admin, body: { collectionId: "custom-news", reviewed: await queue("shop", [["custom-news", article.id]]) } });
  assert.deepEqual(await news(), ["Closing"]);
  const restored = await call("POST", "/cms/history", { token: admin, body: { revision: published.revision, confirm: true, expectedRevision: mistake.revision } });
  assert.deepEqual([live(), marker()], [restored.revision, restored.revision]);
  assert.deepEqual(await news(), ["Opening"]);
  const [version] = await newest();
  assert.deepEqual([version.revision, version.event], [restored.revision, "restored"]);
  assert.equal(catalogue(), sold);
  assert.equal((await call("GET", "/shop/products")).products[0].title, "Teapot");
  await renameTeapot("Teapot");

  // Shoppers ---------------------------------------------------------------------
  const other = contents(b);
  const shopper = { name: "Ada", email: "ada@example.test", password: "correct horse battery" };
  const account = await call("POST", "/auth/sign-up", { body: shopper });
  await call("POST", "/auth/sign-in", { site: "journal", body: { ...shopper, scope: "shop" }, status: 401 });
  await call("GET", "/shop/orders", { token: account.token, site: "journal", status: 401 });

  const cart = { cart: { lines: [{ slug: "teapot", quantity: 1 }], updatedAt: new Date().toISOString() }, lineRevisions: { teapot: randomUUID() } };
  const saveCart = (revision, status) => call("POST", "/shop/cart", { token: account.token, body: { action: "save", revision, snapshot: cart }, status });
  await saveCart(0);
  await saveCart(1);
  await saveCart(1, 409);
  assert.equal((await call("GET", "/shop/cart", { token: account.token })).saved.revision, 2);

  const checkout = (quantity = 1) => ({
    lines: [{ slug: "teapot", quantity }], customer: { name: "Ada", email: shopper.email }, paymentMethod: "eft",
    shipping: { name: "Ada", address: "1 Road", city: "Cape Town", postalCode: "8001", country: "ZA", method: "domestic" }
  });
  const key = "simulated:" + randomUUID();
  const { order } = await call("POST", "/shop/checkout", { token: account.token, key, body: checkout(2), status: 201 });
  assert.deepEqual((await call("POST", "/shop/checkout", { token: account.token, key, body: checkout(2), status: 201 })).order, order, "a retry is one order");
  assert.deepEqual((await call("GET", "/shop/orders", { token: account.token })).orders.map(row => row.orderNumber), [order.orderNumber]);
  await call("GET", `/shop/orders/${order.orderNumber}`, { token: account.token });
  await call("GET", `/shop/orders/${order.orderNumber}`, { token: account.token, site: "journal", status: 401 });
  assert.equal(query(`select inventory from ${a}.products;`), "3");
  assert.equal(contents(b), other, "a checkout left the other shop alone");
  assert.equal(query("select count(*) from source_private.records where collection in ('orders','customers','products');"), "0", "no shop record reaches the content store");
  assert.equal((await call("GET", records("orders"), { token: admin })).total, 1);
  assert.equal((await call("GET", records("orders"), { token: admin, site: "journal" })).total, 0);
  await call("GET", "/content/collections/orders/records", { status: 404 });

  // One request's client can't follow a nested request to another site.
  await withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "shop" } }, true, async () => {
    const mine = getServiceClient();
    await withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "journal" } }, true, async () => {
      assert.notEqual(getServiceClient(), mine);
      assert.equal((await mine.from("products").select("title").single()).data.title, "Teapot");
      assert.equal((await getServiceClient().from("products").select("title").single()).data.title, "Journal teapot");
    }, true);
    assert.equal((await mine.from("products").select("id").eq("id", twin.id).maybeSingle()).data, null);
    await assert.rejects(async () => { const { error } = await mine.from("products").upsert({ id: made.id }); throw new Error(error.message); }, /don’t support/);
    assert.equal((await mine.from("cms_publication").select("*")).error.code, "PT403");
    assert.equal((await mine.rpc("cms_publish_reviewed", {})).error.code, "PT403");
  }, true);

  // What is left to settle, and an unreadable shop is never "nothing" -------------
  const attempt = randomUUID();
  const inShop = (name, args) => withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "shop" } }, true, async () => {
    const { error } = await getServiceClient().rpc(name, { p_site_key: "cedar-house/shop", p_id: attempt, p_provider: "stripe", p_amount_minor: 2500, p_currency: "usd", ...args });
    assert.equal(error, null);
  }, true);
  await inShop("finance_reserve_checkout", {
    p_key_hash: "a".repeat(64), p_request_hash: "b".repeat(64), p_principal: "guest", p_order_number: "X-1", p_discount_id: null,
    p_checkout_payload: { lowStockThreshold: 5, customer: { updateProfile: false, marketingOptIn: false }, order: {
      order_number: "X-1", customer_email: "guest@example.test", customer_name: "Guest", payment_method: "card", currency: "USD",
      total: 25, subtotal: 25, discount_total: 0, item_count: 1, items: "[]"
    } },
    p_products: [{ id: made.id, slug: "teapot", unitAmountMinor: 2500, currency: "usd", quantity: 1, preorder: false }]
  });
  const unsettled = async slug => {
    const { open, review, payable } = await unsettledPayments("cedar-house", slug);
    return [open, review, payable];
  };
  assert.deepEqual(await unsettled("shop"), [1, 0, 0]);
  assert.deepEqual(await unsettled("journal"), [0, 0, 0]);
  assert.deepEqual(await unsettled("careers"), [0, 0, 0]);
  assert.deepEqual((await call("GET", site("shop") + "/features", { token: admin })).inUse, { auth: 1, commerce: 1 });
  assert.match((await call("PATCH", site("shop") + "/features", { token: admin, body: { features: ["forms"] }, status: 409 })).message, /1 customer and 1 product/);
  query("alter function public.source_shop(text,text,text,text,text,jsonb) rename to source_shop_off;");
  assert.equal((await call("DELETE", site("shop"), { token: owner, status: 503 })).code, "payment_attempts_unavailable");
  await call("GET", "/shop/products", { status: 503 });
  assert.match((await call("GET", records("products"), { token: admin, status: 503 })).message, /006_shops\.sql/);
  await call("GET", records("custom-news"), { token: admin });
  query("alter function public.source_shop_off(text,text,text,text,text,jsonb) rename to source_shop;");
  // A template step that hasn't reached this shop stops it at once, without repeated attempts.
  query("update source_private.shops set position=position-1 where workspace='cedar-house' and site='shop';");
  const started = Date.now();
  await call("GET", records("products"), { token: admin, status: 503 });
  assert.ok(Date.now() - started < 1000, "an outdated shop must fail without retries");
  query("update source_private.shops set position=position+1 where workspace='cedar-house' and site='shop';");
  await inShop("finance_record_session", { p_reference: "cs_fixture", p_redirect_url: "https://pay.example.test/x" });

  // The website can't answer, so an administrator closes the payment. It is paid after all.
  const resolvePayment = (action, options) => call("POST", "/finance/resolve", { token: admin, body: { attemptId: attempt, action }, ...options });
  await resolvePayment("close_unpaid", { token: editor, status: 403 });
  await resolvePayment("close_unpaid", { site: "journal", status: 404 });
  assert.deepEqual(await resolvePayment("close_unpaid"), { attemptId: attempt, status: "expired" });
  assert.deepEqual(await unsettled("shop"), [0, 0, 1], "the customer's page may still take money");
  assert.equal((await resolvePayment("late_payment_handled", { status: 409 })).code, "no_late_payment");
  await inShop("finance_settle_checkout", { p_reference: "cs_fixture", p_status: "paid" });
  const paymentsToReview = async () => (await call("GET", "/finance/recovery", { token: admin })).attempts.map(({ id, status, issue, reference }) => ({ id, status, issue, reference }));
  assert.deepEqual(await paymentsToReview(), [{ id: attempt, status: "expired", issue: "late_payment", reference: "cs_fixture" }]);
  // Who and what it was for is still known after the checkout ended.
  const [review] = (await call("GET", "/finance/recovery", { token: admin })).attempts;
  assert.deepEqual((({ orderNumber, amount, currency, customerName, customerEmail, paid }) => ({ orderNumber, amount, currency, customerName, customerEmail, paid }))(review),
    { orderNumber: "X-1", amount: 25, currency: "USD", customerName: "Guest", customerEmail: "guest@example.test", paid: null });
  await call("GET", "/finance/recovery", { token: editor, status: 403 });
  assert.deepEqual(await unsettled("shop"), [0, 1, 0]);
  // A full page of older open payments can't hide it.
  query(`insert into ${a}.finance_checkout_attempts (id,site_key,provider,key_hash,request_hash,principal,amount_minor,currency,status,provider_reference,order_number,created_at,recovery_after,checkout_payload,products)
    select gen_random_uuid(),'cedar-house/shop','stripe','busy-'||n,'busy','guest',300,'usd','pending','cs_busy_'||n,'busy-'||n,now()-interval '1 hour',now()+interval '1 day','{}','[]' from generate_series(1,30) n;`);
  const busy = await call("GET", "/finance/recovery", { token: admin });
  assert.deepEqual([busy.attempts.length, busy.more, busy.attempts[0].id], [25, true, attempt]);
  assert.equal((await call("POST", "/finance/recovery", { token: admin })).review, true);
  query(`delete from ${a}.finance_checkout_attempts where request_hash='busy';`);
  await resolvePayment("late_payment_handled");
  assert.deepEqual(await paymentsToReview(), []);
  assert.deepEqual(await unsettled("shop"), [0, 0, 0]);
  assert.equal(query(`select closed_by || '|' || late_payment_handled_by from ${a}.finance_checkout_attempts where id='${attempt}';`),
    `${SAMPLE_PEOPLE.hannah.email}|${SAMPLE_PEOPLE.hannah.email}`);

  // One scheduled job settles payments in every shared shop ----------------------
  // Each website holds its own payment. Its notice to the API never arrived.
  const websites = [];
  const document = JSON.parse(query("select document from public.agency_documents where id='agency';"));
  for (const slug of ["shop", "journal"]) {
    const [key, secret] = ["cedar-house/" + slug, `fixture-payment-secret-for-${slug}-website`];
    const account = { provider: "fixture", mode: slug === "shop" ? "live" : "test", fingerprint: "fixture" };
    let payment;
    const references = ["pay_" + slug, "pay_late", "pay_short", "pay_notice", "pay_nobody"];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const [signature, text] = [request.headers[paymentSignatureHeader], Buffer.concat(chunks).toString()];
      assert.ok(await verifyPaymentMessage(secret, { kind: "api", path: request.url, site: key, body: text }, signature), "each shop asks its own website");
      if (request.url === websitePaymentPaths.start) {
        const { attemptId, amountMinor, currency } = JSON.parse(text);
        payment = { attemptId, amountMinor, currency, status: "pending", reference: references.shift(), redirectUrl: "https://pay.example.test/" + slug };
      }
      const reply = JSON.stringify(request.url === websitePaymentPaths.describe
        ? { ...account, methods: ["card"], currencies: { usd: { min: 50, max: 99_999_999 } } } : { account, payment });
      response.setHeader(paymentSignatureHeader, await signPaymentMessage(secret, { kind: "reply", request: signature, status: 200, site: key, body: reply }));
      response.end(reply);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    websites.push({ server, slug, secret, pay: (reported) => { payment = { ...payment, status: "paid", redirectUrl: undefined, ...reported }; } });
    document.workspaces.find(x => x.key === "cedar-house").sites.find(x => x.slug === slug).siteUrl = `http://127.0.0.1:${server.address().port}`;
    const prefix = `WORKSPACE_CEDAR_HOUSE__SITE_${slug.toUpperCase()}_`;
    Object.assign(process.env, { [prefix + "PAYMENT_PROVIDER"]: "website", [prefix + "PAYMENT_SITE_SECRET"]: secret, CRON_SECRET: "fixture-worker-secret-of-32-characters" });
  }
  query(`update public.agency_documents set document=${literal(JSON.stringify(document))}, version=version+1 where id='agency';`);
  const recover = () => call("GET", "/cron/payments", { token: process.env.CRON_SECRET });
  try {
    // Reads the directory again, so the addresses above are in use.
    assert.ok((await recover()).sites >= 2);
    // The signed loopback adapter reports a live sale for a member and
    // a test sale for a guest at the other shop. Nothing leaves this machine.
    const policy = { permissions: ["download"], roles: [{ id: "paid", label: "Paid", permissions: ["download"] }] };
    const configure = (version, products) => call("PUT", "/cms/member-policy", {
      token: owner, body: { version, policy: { ...policy, products } }
    });
    const access = () => call("GET", "/auth/access", { token: account.token });
    await configure(0, { [made.id]: "paid" });
    const body = { ...checkout(), paymentMethod: "card" };
    assert.equal((await call("POST", "/shop/checkout", { key: randomUUID(), body, status: 401 })).code, "membership_signin_required");
    for (const { slug, pay } of websites) {
      const token = slug === "shop" ? account.token : undefined;
      const { payment } = await call("POST", "/shop/checkout", { site: slug, token, key: randomUUID(), body, status: 201 });
      assert.equal(payment.redirectUrl, "https://pay.example.test/" + slug);
      pay();
    }
    assert.deepEqual((await access()).roles, [], "a hold gives no membership");
    await configure(1, {});
    assert.equal((await recover()).checked, 0, "a fresh payment is left to the shopper and the notice");
    for (const shop of [a, b]) query(`update ${shop}.finance_checkout_attempts set created_at = now() - interval '10 minutes' where status = 'pending';`);
    const { checked, paid, review } = await recover();
    assert.deepEqual({ checked, paid, review }, { checked: 2, paid: 2, review: [] });
    assert.deepEqual((await access()).roles, ["paid"], "recovered payment honors the role at reservation");
    for (const [shop, reference] of [[a, "pay_shop"], [b, "pay_journal"]]) {
      assert.equal(query(`select o.payment_status || '|' || t.provider_reference from ${shop}.orders o join ${shop}.finance_checkout_attempts t on t.id = o.payment_attempt_id;`), "paid|" + reference);
    }
    assert.equal((await recover()).checked, 0);

    // Staff run an order that checkout made without a billing address --------
    const [placed] = (await call("GET", records("orders"), { token: admin })).records.filter(row => row.values.paymentAttemptId);
    assert.equal(query(`select concat_ws(',', billing_name, billing_address, billing_city, billing_postal_code, billing_country) = '' and billing_name is null from ${a}.orders where id='${placed.id}';`), "t");
    const orderPath = `${records("orders")}/${placed.id}`;
    const change = async (values, status = 200) => {
      const current = await call("GET", orderPath, { token: admin });
      return call("PUT", orderPath, { token: admin, status, body: {
        expectedModifiedAt: current.modifiedAt, record: { ...current, values: { ...current.values, ...values } }
      } });
    };
    const stored = () => query(`select to_jsonb(o) - array['status','notes','tracking_number','updated_at'] from ${a}.orders o where id='${placed.id}';`);
    const facts = stored();
    await change({});
    await change({ status: "fulfilled" });
    await change({ trackingNumber: "TRACK-1" });
    await change({ notes: "Left at reception" });
    const shipped = await change({ status: "shipped" });
    assert.deepEqual([shipped.values.status, shipped.values.trackingNumber, shipped.values.notes], ["shipped", "TRACK-1", "Left at reception"]);
    assert.equal(stored(), facts, "fulfilment wrote nothing else, not even over NULL");
    // The database still refuses, for staff and for the site's own writes.
    await change({ customerName: "Someone else" }, 409);
    await change({ paymentStatus: "awaiting" }, 403);
    await change({ status: "paid" }, 400);
    for (const patch of [{ total: 1 }, { subtotal: 1 }, { customerEmail: "other@example.test" }, { customerName: "Someone else" },
      { billingName: "Someone else" }, { paymentStatus: "awaiting" }, { status: "paid" }]) {
      await withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "shop" } }, true, () =>
        assert.rejects(updateSystemRecord("orders", placed.id, patch), { code: "conflict" }, JSON.stringify(patch)), true);
    }
    assert.equal(stored(), facts);

    // Closed by hand while the customer's page is still open, then paid. This notice is lost too.
    const { payment } = await call("POST", "/shop/checkout", { key: randomUUID(), body: { ...checkout(), paymentMethod: "card" }, status: 201 });
    const decide = action => call("POST", "/finance/resolve", { token: admin, body: { attemptId: payment.attemptId, action } });
    await decide("close_unpaid");
    websites[0].pay();
    const late = await recover();
    assert.deepEqual([late.checked, late.paid, late.review], [1, 0, ["cedar-house/shop"]]);
    assert.deepEqual(await paymentsToReview(), [{ id: payment.attemptId, status: "expired", issue: "late_payment", reference: "pay_late" }]);
    assert.equal((await recover()).checked, 0);
    await decide("late_payment_handled");

    // The website reports another amount. The order isn't paid, and the list shows what arrived.
    const short = await call("POST", "/shop/checkout", { key: randomUUID(), body: { ...checkout(), paymentMethod: "card" }, status: 201 });
    websites[0].pay({ amountMinor: 1000 });
    query(`update ${a}.finance_checkout_attempts set created_at = now() - interval '10 minutes' where status = 'pending';`);
    assert.equal((await recover()).paid, 0);
    // The same facts are there while it is open and after somebody closed it.
    for (const status of ["pending", "expired"]) {
      const [{ id, issue, amount, currency, paid, customerEmail, items, ...rest }] = (await call("GET", "/finance/recovery", { token: admin })).attempts;
      assert.deepEqual({ id, issue, amount, currency, paid, customerEmail, items, status: rest.status }, {
        id: short.payment.attemptId, issue: "mismatch", amount: 25, currency: "USD", paid: { amount: 10, currency: "USD" },
        customerEmail: shopper.email, items: [{ name: "Teapot", quantity: 1 }], status
      });
      await call("POST", "/finance/resolve", { token: admin,
        body: { attemptId: id, action: status === "pending" ? "close_unpaid" : "late_payment_handled" } });
    }
    assert.deepEqual(await paymentsToReview(), []);
    assert.equal(query(`select unpaid_order is null from ${a}.finance_checkout_attempts where id='${short.payment.attemptId}';`), "t",
      "the customer's details go once it is handled");

    // Archived while a customer is paying. The website's notice still makes it an order.
    const settings = await call("GET", site("shop") + "/features", { token: admin });
    const startPayment = () => call("POST", "/shop/checkout", { key: randomUUID(), body: { ...checkout(), paymentMethod: "card" }, status: 201 });
    const attemptOf = ({ payment: { attemptId } }) => query(`select status || '|' || (unpaid_order is null) from ${a}.finance_checkout_attempts where id='${attemptId}';`);
    const paying = await startPayment();
    await call("DELETE", site("shop"), { token: owner });
    for (const [method, path, body] of [["GET", "/shop/products"], ["POST", "/shop/checkout", { ...checkout(), paymentMethod: "card" }], ["GET", "/site/revision"]]) {
      assert.equal((await call(method, path, { body, key: randomUUID(), status: 404 })).code, "site_not_found");
    }
    websites[0].pay();
    const notify = async (signedWith, status) => {
      const body = { attemptId: paying.payment.attemptId, reference: "pay_notice" };
      const signature = await signPaymentMessage(signedWith, { kind: "website", path: paymentNoticePath, site: "cedar-house/shop", body: JSON.stringify(body) });
      return call("POST", paymentNoticePath.replace("/api", ""), { body, headers: { [paymentSignatureHeader]: signature }, status });
    };
    assert.equal((await notify(websites[1].secret, 401)).code, "invalid_signature");
    assert.equal(attemptOf(paying), "pending|true");
    await notify(websites[0].secret, 200);
    assert.equal(attemptOf(paying), "paid|true");
    await call("POST", site("shop") + "/restore", { token: owner });
    assert.deepEqual(await call("GET", site("shop") + "/features", { token: admin }), settings);
    const orderNumber = query(`select order_number from ${a}.orders where payment_attempt_id='${paying.payment.attemptId}';`);
    assert.equal((await call("GET", `${records("orders")}?search=${orderNumber}`, { token: admin })).total, 1);

    // Nobody paid this one. The scheduled check ends it on the archived site, and later clears the customer's details.
    const leaving = await startPayment();
    await call("DELETE", site("shop"), { token: owner });
    websites[0].pay({ status: "expired" });
    query(`update ${a}.finance_checkout_attempts set created_at = now() - interval '10 minutes' where status = 'pending';`);
    const quiet = await recover();
    assert.deepEqual([quiet.checked, quiet.expired, quiet.review], [1, 1, []]);
    assert.equal(attemptOf(leaving), "expired|false");
    query(`update ${a}.finance_checkout_attempts set updated_at = now() - interval '31 days' where status = 'expired';`);
    await recover();
    assert.equal(attemptOf(leaving), "expired|true");
    await call("POST", site("shop") + "/restore", { token: owner });
  } finally {
    for (const { server } of websites) server.close();
  }

  // Copy, archive and restore ---------------------------------------------------
  await call("POST", site("shop") + "/duplicate", { token: owner, body: { name: "Second shop", slug: "second" } });
  assert.deepEqual((await call("GET", site("second") + "/features", { token: owner })).features.toSorted(), features);
  assert.notEqual(schemaOf("second"), a);
  assert.equal((await call("GET", records("products"), { token: owner, site: "second" })).total, 0);
  assert.equal((await call("GET", records("customers"), { token: owner, site: "second" })).total, 0);

  // A copy without a shop is still a site, with those features off.
  query("alter function public.source_shop_install(text,text,text,text) rename to source_shop_install_off;");
  await call("POST", site("shop") + "/duplicate", { token: owner, body: { name: "Third shop", slug: "third" } });
  assert.deepEqual((await call("GET", site("third") + "/features", { token: owner })).features, ["forms"]);
  query("alter function public.source_shop_install_off(text,text,text,text) rename to source_shop_install;");

  const kept = contents(a);
  await call("DELETE", site("shop"), { token: owner });
  await call("GET", "/shop/products", { status: 404 });
  await call("POST", site("shop") + "/restore", { token: owner });
  assert.equal(contents(a), kept, "archiving and restoring keeps every shop record");
  assert.equal((await call("GET", "/shop/products")).products[0].title, "Teapot");
  await call("GET", `/shop/orders/${order.orderNumber}`, { token: account.token });

  // An empty shop turns off through the API, and stays installed.
  await call("PATCH", site("second") + "/features", { token: admin, body: { features: ["forms"] } });
  await call("GET", "/shop/products", { site: "second", status: 404 });
  assert.notEqual(schemaOf("second"), "");

  // A person has to look first: neither the site nor its workspace goes before that.
  const payments = sql => query(`update ${a}.finance_checkout_attempts set ${sql} where id='${attempt}';`);
  const unhandled = "status='expired', recovery_issue='late_payment', late_payment_handled_by=null, late_payment_handled_at=null";
  const refusedDeletion = (path, code) => call("DELETE", path, { token: owner, status: 409 }).then(refusal => {
    assert.equal(refusal.code, code);
    return refusal.message;
  });
  const wholeWorkspace = "/cms/agency/workspaces/cedar-house";
  payments("payable_until=now()+interval '30 minutes'");
  assert.match(await refusedDeletion(site("shop"), "payments_unsettled"), /payment page may still be open\. Wait up to 30 minutes/);
  payments("payable_until=null, " + unhandled);
  assert.match(await refusedDeletion(site("shop"), "payments_unsettled"), /^Money arrived for 1 checkout /);
  await resolvePayment("late_payment_handled");

  // The workspace also waits for a minute after each shop closed, and for its open payments.
  await call("DELETE", site("shop"), { token: owner });
  assert.match(await refusedDeletion(wholeWorkspace, "shop_active"), /^Archive .+ first\. Then wait a minute/);
  await call("DELETE", site("journal"), { token: owner });
  await refusedDeletion(wholeWorkspace, "shop_closing");
  closedEarlier();
  payments("status='pending'");
  assert.match(await refusedDeletion(wholeWorkspace, "payments_unsettled"), /^1 payment is still open on .+\. Wait for it to finish\.$/);
  payments(unhandled);
  assert.match(await refusedDeletion(wholeWorkspace, "payments_unsettled"), /^Money arrived for 1 checkout .* restore it first\.$/);
  await call("POST", site("shop") + "/restore", { token: owner });
  await resolvePayment("late_payment_handled");
  await call("DELETE", site("shop"), { token: owner });
  closedEarlier();
  await call("DELETE", wholeWorkspace, { token: owner });
  console.log("Passed HTTP → API → SQL for two shops: install, publish, checkout, isolation, payments through each website, recovery, late payments, copy, archive, restore and deletion");
} finally {
  server.close();
}
