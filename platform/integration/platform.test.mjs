import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { jsonPost, marketingSite, otherSite, shopSite, startFixture } from "./fixture.mjs";

const companionSource = fileURLToPath(new URL("../../../three-acts-source/", import.meta.url));
const sourceCheckout = process.env.THREE_ACTS_SOURCE_PATH ?? companionSource;
const sourceBackendModule = pathToFileURL(resolve(sourceCheckout, "apps/cms/src/cms/rest-backend.ts"));
const { createRestCmsBackend } = await import(sourceBackendModule.href);
const sourceRequire = createRequire(sourceBackendModule);
const loadSdkExport = (name) => import(pathToFileURL(sourceRequire.resolve(name)).href);
const { ApiRequestError, createApiClient, createWebsiteClient } = await loadSdkExport("@three-acts/sdk");
const { createPublishedContent } = await loadSdkExport("@three-acts/sdk/content");

function fromApi(status, code) {
  return (error) => error instanceof ApiRequestError && error.status === status && error.code === code;
}

async function publish(backend, collection, values) {
  const record = await backend.data.createRecord(collection, values);
  await backend.data.setPublishStatus(collection, [record.id], "queued_to_publish");
  assert.equal((await backend.data.publishQueued(collection)).published, 1);
  return record;
}

test("packaged SDK and Source use one real HTTP API across workspaces and sites", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixture();
  t.after(() => fixture.close());

  const baseUrl = fixture.origin + "/api";
  const publishToken = await fixture.getEditorToken();
  const alphaOnlyToken = await fixture.getAlphaEditorToken();
  const scopedFetch = (site, token) => createApiClient({ ...site, baseUrl, getAuthToken: () => token }).apiFetch;
  const source = (site, token = publishToken) => createRestCmsBackend({ apiFetch: scopedFetch(site, token) });
  const publicContent = (site) => createPublishedContent({ ...site, origin: fixture.origin });
  const siteClient = (identity) => createWebsiteClient({ ...identity, baseUrl, storage: null });
  const storefront = siteClient(shopSite);
  const marketing = siteClient(marketingSite);
  const category = "shared-fixture-catalogue";

  await t.test("agency owners manage projects inside one organisation", async () => {
    const agency = (token) => createApiClient({ baseUrl, getAuthToken: () => token }).apiFetch;
    const owner = agency(publishToken);
    const workspacePath = `/cms/agency/workspaces/${shopSite.workspace}`;
    const editor = agency(alphaOnlyToken);
    const existing = await editor(workspacePath);
    assert.deepEqual(existing.projects.map(({ key, legacy }) => [key, legacy]).sort(), [["launch", true], ["main", true]]);
    assert.deepEqual(existing.sites.map(({ slug, projectKey }) => [slug, projectKey]).sort(), [["launch", "launch"], ["main", "main"]]);

    const project = { name: "Commerce Services", slug: "commerce-services" };
    await assert.rejects(editor(workspacePath + "/projects", jsonPost(project)), fromApi(403, "forbidden"));
    const created = await owner(workspacePath + "/projects", jsonPost(project));
    assert.deepEqual(created.projects.find(({ key }) => key === project.slug), {
      key: project.slug, name: project.name, legacy: false
    });
    const projectPath = workspacePath + "/projects/" + project.slug;
    await owner(projectPath, { method: "PATCH", body: JSON.stringify({ name: "Commerce project" }) });
    for (const site of [{ slug: "catalogue", name: "Catalogue" }, { slug: "portal", name: "Customer portal" }]) {
      await owner(workspacePath + "/sites", jsonPost({ ...site, projectKey: project.slug }));
    }
    const registered = await owner(workspacePath);
    assert.equal(registered.projects.find(({ key }) => key === project.slug).name, "Commerce project");
    assert.deepEqual(registered.sites.filter(({ projectKey }) => projectKey === project.slug).map(({ slug }) => slug).sort(), ["catalogue", "portal"]);
    await assert.rejects(editor(`/cms/agency/workspaces/${otherSite.workspace}`), fromApi(404, "not_found"));
  });

  await t.test("project editorial sharing is explicit and preserves each website's own publication", async () => {
    const catalogueSite = { workspace: shopSite.workspace, site: "catalogue" };
    const portalSite = { workspace: shopSite.workspace, site: "portal" };
    const article = { slug: "common-terms", title: "Shared terms", body: "Catalogue terms mirrored by the portal." };
    await fixture.seedArticle(catalogueSite, article);
    await fixture.seedArticle(portalSite, { ...article, title: "Portal's own terms" });
    const shared = await publicContent(portalSite).listProjectRecords("articles");
    assert.deepEqual(shared.map(({ values }) => values.title), [article.title]);
    assert.equal((await publicContent(portalSite).getArticle(article.slug)).title, "Portal's own terms");
    await assert.rejects(publicContent(portalSite).listProjectRecords("authors"), fromApi(404, "project_content_unavailable"));
    await assert.rejects(publicContent(marketingSite).listProjectRecords("articles"), fromApi(404, "project_content_unavailable"));
    await assert.rejects(publicContent(otherSite).listProjectRecords("articles"), fromApi(404, "project_content_unavailable"));
  });

  await t.test("Source creates, queues and publishes snapshots in the selected site only", async () => {
    const collection = "article-categories";
    const authoring = source(marketingSite, alphaOnlyToken);
    const other = source(otherSite);
    const visible = await createApiClient({ baseUrl, getAuthToken: () => alphaOnlyToken }).apiFetch("/cms/workspaces");
    assert.deepEqual(visible.map(({ key }) => key), [marketingSite.workspace]);
    assert.deepEqual(visible[0].sites.map(({ slug }) => slug).sort(), ["catalogue", "launch", "main", "portal"]);
    await assert.rejects(source(otherSite, alphaOnlyToken).data.listCollections(), { status: 403, code: "forbidden" });
    await assert.rejects(source(marketingSite, null).data.listCollections(), { status: 401, code: "unauthorized" });

    const slug = "launch-news";
    const articleCategory = await authoring.data.createRecord(collection, { slug, name: "Launch news" });
    assert.equal((await authoring.data.getRecord(collection, articleCategory.id)).values.name, "Launch news");
    assert.deepEqual(await publicContent(marketingSite).listRecords(collection), []);
    await authoring.data.setPublishStatus(collection, [articleCategory.id], "queued_to_publish");
    assert.deepEqual(await publicContent(marketingSite).listRecords(collection), []);
    assert.equal((await authoring.data.publishQueued(collection)).published, 1);
    await publish(other, collection, { slug, name: "Beta news" });

    assert.deepEqual((await publicContent(marketingSite).listRecords(collection)).map(({ values }) => values.name), ["Launch news"]);
    assert.deepEqual((await publicContent(otherSite).listRecords(collection)).map(({ values }) => values.name), ["Beta news"]);
    assert.deepEqual(await publicContent({ workspace: shopSite.workspace }).listRecords(collection), []);

    const updated = await authoring.data.getRecord(collection, articleCategory.id);
    await authoring.data.saveRecord(collection, {
      ...updated,
      publishStatus: "draft",
      values: { ...updated.values, name: "Unpublished revision" }
    }, { expectedModifiedAt: updated.modifiedAt });
    assert.equal((await publicContent(marketingSite).listRecords(collection))[0].values.name, "Launch news");
  });

  await t.test("Source calls the selected rebuild hook and polls the matching project", async () => {
    const publishing = source(marketingSite, alphaOnlyToken).publishing;
    await assert.rejects(source(otherSite, alphaOnlyToken).publishing.deploy(), { status: 403, code: "forbidden" });

    const trigger = await publishing.deploy();
    assert.equal(trigger.triggered, true);
    assert.equal(trigger.jobId, "job_launch");
    assert.equal(trigger.baselineDeploymentId, "dpl_OldLaunch");
    assert.deepEqual(fixture.deployHooks, ["launch"]);

    const latest = await publishing.deployStatus({ after: trigger.baselineDeploymentId, since: trigger.triggeredAt });
    assert.equal(latest.state, "READY");
    assert.equal(latest.id, "dpl_launch");
    await assert.rejects(source(shopSite).publishing.deployStatus({ id: latest.id }), { status: 404, code: "not_found" });
  });

  await t.test("Source and the SDK discover and publish a site-specific CMS schema", async () => {
    const collection = "custom-courses";
    const backend = source(marketingSite, alphaOnlyToken);
    const schema = (await backend.data.listCollections()).find(({ id }) => id === collection);
    assert.equal(schema.label, "Courses");
    assert.equal(schema.fields.find(({ key }) => key === "summary").type, "textarea");
    const values = { title: "Fixture course", slug: "fixture-course", summary: "Editorial extension for the launch site." };
    await publish(backend, collection, values);
    const records = await publicContent(marketingSite).listRecords(collection);
    assert.deepEqual(records.map((record) => record.values), [values]);
    assert.ok(!(await source(shopSite).data.listCollections()).some(({ id }) => id === collection));
  });

  await t.test("the marketing site can submit forms while its commerce is disabled", async () => {
    const getMarketing = scopedFetch(marketingSite);
    assert.deepEqual((await marketing.site.features()).features, ["forms"]);
    await assert.rejects(marketing.commerce.products(), fromApi(404, "feature_disabled"));
    await assert.rejects(getMarketing("/auth/sign-up", jsonPost({})), fromApi(404, "feature_disabled"));
    await assert.rejects(getMarketing("/forms/submit", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{"
    }), fromApi(400, "invalid_json"));

    const email = "launch-form@example.test";
    await marketing.forms.submit({ form: "newsletter", email });
    const forms = await source(marketingSite).data.listRecords("form-submissions");
    assert.deepEqual(forms.records.map(({ values }) => values.email), [email]);
    assert.deepEqual((await source(shopSite).data.listRecords("form-submissions")).records, []);
    await assert.rejects(getMarketing("/content/collections/form-submissions/records"), fromApi(404, "not_found"));
  });

  await t.test("shopper sessions, API pricing and orders stay with the shopper and website", async () => {
    const email = "checkout-shopper@example.test";
    const password = "fixture-shopper-password";
    const shopper = await storefront.auth.signUp({ name: "Fixture Shopper", email, password });
    assert.equal(shopper.site, shopSite.site);
    assert.equal(shopper.workspace, shopSite.workspace);
    const token = storefront.auth.getAccessToken();
    assert.ok(token);

    const ownShop = scopedFetch(shopSite, token);
    assert.equal((await ownShop("/auth/session")).user.id, shopper.id);
    assert.equal((await storefront.account.get()).customer.email, email);
    assert.deepEqual(await scopedFetch(otherSite, token)("/auth/session"), { user: null });
    assert.deepEqual(await scopedFetch(marketingSite, token)("/auth/session"), { user: null });
    await assert.rejects(scopedFetch(otherSite, token)("/shop/orders"), fromApi(401, "unauthorized"));

    await publish(source(shopSite), "product-categories", { name: "Fixture Catalogue", slug: category });
    const product = await publish(source(shopSite), "products", {
      title: "Fixture Product",
      slug: "fixture-product",
      sku: "FIXTURE-100",
      category,
      price: 25,
      currency: "USD",
      inventory: 10,
      availability: "in_stock",
      shortDescription: "A locally priced digital product used for checkout verification.",
      images: JSON.stringify([{ src: "https://media.example.test/fixture-alpha/product.webp" }])
    });
    const quoteInput = { lines: [{ slug: product.values.slug, quantity: 2 }], country: "US", shippingMethod: "domestic" };
    const quote = await storefront.commerce.quote(quoteInput);
    assert.equal(quote.currency, "USD");
    assert.equal(quote.breakdown.itemCount, 2);
    assert.equal(quote.breakdown.total, 50);
    await assert.rejects(storefront.commerce.quote({ ...quoteInput, lines: [{ slug: product.values.slug, quantity: 11 }] }), fromApi(400, "validation_error"));

    const result = await storefront.commerce.checkout({
      lines: quoteInput.lines,
      customer: { name: "Fixture Shopper", email },
      shipping: { name: "Fixture Shopper", address: "1 Fixture Road", city: "Fixture City", postalCode: "00001", country: "US", method: "domestic" },
      paymentMethod: "card"
    });
    const order = result.order;
    assert.equal(order.paymentStatus, "paid");
    assert.equal(order.total, quote.breakdown.total);
    assert.equal(order.customerEmail, email);
    assert.ok(order.orderNumber);
    assert.deepEqual((await storefront.commerce.orders()).orders.map(({ id }) => id), [order.id]);
    const orderPath = "/shop/orders/" + encodeURIComponent(order.orderNumber);
    assert.equal((await storefront.commerce.order(order.orderNumber)).order.id, order.id);

    const otherShopper = siteClient(shopSite);
    await otherShopper.auth.signUp({ name: "Other Shopper", email: "other-shopper@example.test", password });
    assert.deepEqual((await otherShopper.commerce.orders()).orders, []);
    await assert.rejects(scopedFetch(shopSite, otherShopper.auth.getAccessToken())(orderPath), fromApi(404, "not_found"));
    await assert.rejects(scopedFetch(otherSite, token)(orderPath), fromApi(401, "unauthorized"));

    assert.equal((await source(shopSite).data.getRecord("products", product.id)).values.inventory, 8);
    await storefront.auth.signOut();
    assert.equal(storefront.auth.getAccessToken(), null);
    await assert.rejects(storefront.commerce.orders(), fromApi(401, "unauthorized"));
  });
});
