import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { accountSite, fixtureMediaHost, jsonPost, marketingSite, otherSite, shopSite, startFixture, tourForm } from "./fixture.mjs";

const companionSource = fileURLToPath(new URL("../../three-acts-source/", import.meta.url));
const sourceCheckout = process.env.THREE_ACTS_SOURCE_PATH ?? companionSource;
const sourceBackendModule = pathToFileURL(resolve(sourceCheckout, "src/cms/rest-backend.ts"));
const { createRestCmsBackend } = await import(sourceBackendModule.href);
const { createRestAgencyClient } = await import(pathToFileURL(resolve(sourceCheckout, "src/cms/agency-client.ts")).href);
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

  await t.test("the shared server preserves legacy health and enquiry contracts", async () => {
    const request = (path, init) => fetch(baseUrl + path, init);
    const enquiryHost = { Host: "api.threeacts.dev" };
    // Node fetch derives Host from the URL. Use the HTTP client to exercise
    // host routing on loopback without resolving or contacting that domain.
    const legacyRequest = (path, { headers, method, body } = {}) => new Promise((resolveResponse, reject) => {
      const outgoing = httpRequest(baseUrl + path, { headers: { ...enquiryHost, ...headers }, method }, async (incoming) => {
        try {
          let text = "";
          incoming.setEncoding("utf8");
          for await (const part of incoming) text += part;
          resolveResponse({
            status: incoming.statusCode,
            headers: new Headers(incoming.headers),
            json: () => JSON.parse(text)
          });
        } catch (error) {
          reject(error);
        }
      });
      outgoing.once("error", reject);
      outgoing.end(body);
    });
    const platformHealth = await legacyRequest("/platform-health");
    assert.equal(platformHealth.status, 200);
    assert.equal((await platformHealth.json()).data.service, "three-acts-api");
    const defaultHealth = await request("/health");
    assert.equal((await defaultHealth.json()).data.status, "healthy");

    const legacyHealth = await legacyRequest("/health");
    assert.equal(legacyHealth.status, 200);
    assert.equal(legacyHealth.headers.get("cache-control"), "no-store");
    assert.deepEqual(await legacyHealth.json(), { ok: true });
    const legacyMethod = await legacyRequest("/health", { method: "POST" });
    assert.equal(legacyMethod.status, 405);
    assert.equal(legacyMethod.headers.get("allow"), "GET");
    assert.deepEqual(await legacyMethod.json(), { ok: false });

    const origin = "https://www.threeacts.dev";
    const headers = { Origin: origin };
    const preflight = await legacyRequest("/enquiries", { method: "OPTIONS", headers });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal(preflight.headers.get("access-control-allow-headers"), "Content-Type, Idempotency-Key");
    const blocked = await legacyRequest("/enquiries", { method: "OPTIONS", headers: { Origin: "https://outside.example.test" } });
    assert.equal(blocked.status, 403);
    assert.deepEqual(await blocked.json(), { ok: false, error: "origin_not_allowed" });

    const malformed = await legacyRequest("/enquiries", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{"
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { ok: false, error: "invalid_enquiry" });
    const valid = await legacyRequest("/enquiries", {
      ...jsonPost({ name: "Integration fixture", email: "enquiry@example.test", company: "", topics: ["Design"],
        message: "A local contract test.", source: "contact_form", page: "/contact" }),
      headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": "bb2a2be0-026e-48ac-9438-6d3db238c92a" }
    });
    // A credential-free child must report unavailable without sending mail.
    assert.equal(valid.status, 503);
    assert.deepEqual(await valid.json(), { ok: false, error: "unavailable" });
  });

  await t.test("agency owners manage projects inside one organisation", async () => {
    const agency = (token) => createApiClient({ baseUrl, getAuthToken: () => token }).apiFetch;
    const owner = agency(publishToken);
    const workspacePath = `/cms/agency/workspaces/${shopSite.workspace}`;
    const editor = agency(alphaOnlyToken);
    const existing = await editor(workspacePath);
    assert.deepEqual(existing.projects.map(({ key, legacy }) => [key, legacy]).sort(), [
      ["account", true], ["launch", true], ["main", true]
    ]);
    assert.deepEqual(existing.sites.map(({ slug, projectKey }) => [slug, projectKey]).sort(), [
      ["account", "account"], ["launch", "launch"], ["main", "main"]
    ]);

    const project = { name: "Commerce Services", slug: "commerce-services" };
    await assert.rejects(editor(workspacePath + "/projects", jsonPost(project)), fromApi(403, "forbidden"));
    const created = await owner(workspacePath + "/projects", jsonPost(project));
    assert.deepEqual(created.projects.find(({ key }) => key === project.slug), {
      key: project.slug, name: project.name, legacy: false, sharing: true
    });
    const projectPath = workspacePath + "/projects/" + project.slug;
    await owner(projectPath, { method: "PATCH", body: JSON.stringify({ name: "Commerce project" }) });
    for (const site of [{ slug: "catalogue", name: "Catalogue" }, { slug: "portal", name: "Customer portal" }]) {
      await owner(workspacePath + "/sites", jsonPost({ ...site, projectKey: project.slug }));
    }
    for (const site of [{ slug: "catalogue" }, { slug: "portal" }]) {
      await owner(workspacePath + "/sites/" + site.slug + "/features", {
        method: "PATCH", body: JSON.stringify({ features: site.slug === "portal" ? ["auth", "order-history"] : ["auth", "commerce"] })
      });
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
    assert.deepEqual(visible[0].sites.map(({ slug }) => slug).sort(), ["account", "catalogue", "launch", "main", "portal"]);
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

  await t.test("Source asks the API for a site-scoped media upload and sends no editor credential to storage", async (mediaTest) => {
    const realFetch = globalThis.fetch;
    const requests = [];
    mediaTest.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(String(input));
      if (url.origin === fixture.origin) return realFetch(input, init);
      assert.equal(url.hostname, fixtureMediaHost, "the test never sends the presigned upload outside the fixture");
      requests.push({ url, init });
      return new Response(null, { status: 200 });
    });
    const file = new File(["fixture only"], "cover.webp", { type: "image/webp" });
    await assert.rejects(source(otherSite, alphaOnlyToken).storage.uploadAsset("articles", "coverImage", file),
      { status: 403, code: "forbidden" });
    assert.equal(requests.length, 0);

    const onLaunch = await source(marketingSite, alphaOnlyToken).storage.uploadAsset("articles", "coverImage", file);
    const onMain = await source(shopSite, alphaOnlyToken).storage.uploadAsset("articles", "coverImage", file);
    assert.match(onLaunch.url, /^https:\/\/media\.example\.test\/fixture-alpha\/sites\/launch\//);
    assert.match(onMain.url, /^https:\/\/media\.example\.test\/fixture-alpha\/(?!sites\/)/);
    assert.equal(requests.length, 2);
    assert.match(requests[0].url.pathname, /^\/fixture-bucket\/fixture-alpha\/sites\/launch\//);
    for (const { url, init } of requests) {
      const headers = new Headers(init.headers);
      assert.equal(init.method, "PUT");
      assert.equal(init.credentials, "omit");
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.get("content-type"), file.type);
      assert.equal(url.searchParams.get("X-Amz-Expires"), "600");
      assert.ok(url.searchParams.get("X-Amz-Signature"));
    }
  });

  await t.test("Source and the SDK discover and publish a site-specific CMS schema", async () => {
    const collection = "custom-courses";
    const backend = source(marketingSite, alphaOnlyToken);
    const schema = (await backend.data.listCollections()).find(({ id }) => id === collection);
    assert.equal(schema.label, "Courses");
    assert.equal(schema.fields.find(({ key }) => key === "summary").type, "textarea");
    const values = { title: "Fixture course", slug: "fixture-course", summary: "Editorial extension for the launch site." };
    const course = await publish(backend, collection, values);
    const records = await publicContent(marketingSite).listRecords(collection);
    assert.deepEqual(records.map((record) => record.values), [values]);
    assert.ok(!(await source(shopSite).data.listCollections()).some(({ id }) => id === collection));

    const lessonSchema = (await backend.data.listCollections()).find(({ id }) => id === "custom-lessons");
    const reference = lessonSchema.fields.find(({ key }) => key === "course");
    assert.equal(reference.collectionId, collection);
    assert.equal(reference.type, "reference");
    assert.equal(lessonSchema.fields.find(({ key }) => key === "relatedCourses").cardinality, "multiple");
    const lesson = { title: "Fixture lesson", slug: "fixture-lesson", course: course.id, relatedCourses: JSON.stringify([course.id]) };
    await publish(backend, "custom-lessons", lesson);
    const lessons = await publicContent(marketingSite).listRecords("custom-lessons");
    assert.equal(lessons[0].values.course, course.id);
    assert.deepEqual(JSON.parse(lessons[0].values.relatedCourses), [course.id]);
    await assert.rejects(publicContent(shopSite).listRecords("custom-lessons"), fromApi(404, "not_found"));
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
    const submissionKey = crypto.randomUUID();
    const submit = () => marketing.forms.submit({ form: "newsletter", email }, submissionKey);
    const receipts = await Promise.all([submit(), submit()]);
    assert.ok(receipts[0].submissionId);
    assert.deepEqual(receipts[0], receipts[1]);
    await assert.rejects(marketing.forms.submit({ form: "newsletter", email: "different@example.test" }, submissionKey), fromApi(409, "submission_conflict"));
    const forms = await source(marketingSite).data.listRecords("form-submissions");
    assert.deepEqual(forms.records.map(({ values }) => values.email), [email]);
    assert.deepEqual((await source(shopSite).data.listRecords("form-submissions")).records, []);
    await assert.rejects(getMarketing("/content/collections/form-submissions/records"), fromApi(404, "not_found"));
  });

  await t.test("a configured form belongs to its site and stores a private labelled submission", async () => {
    const form = await marketing.forms.definition(tourForm.id);
    assert.equal(form.label, tourForm.label);
    assert.match(form.revision, /^[a-f0-9]{64}$/);
    assert.equal(form.fields.find(({ key }) => key === "groupSize").required, true);
    const other = siteClient(otherSite);
    assert.notEqual((await other.forms.definition(tourForm.id)).revision, form.revision);
    await assert.rejects(storefront.forms.definition(tourForm.id), fromApi(404, "form_not_found"));
    await assert.rejects(siteClient(accountSite).forms.definition(tourForm.id), fromApi(404, "feature_disabled"));

    const email = "custom-form@example.test";
    const submission = {
      form: form.id, revision: form.revision, email,
      fields: { groupSize: "12", time: "am" }
    };
    await assert.rejects(other.forms.submit(submission), fromApi(409, "form_changed"));
    await assert.rejects(marketing.forms.submit({ ...submission, fields: { time: "am" } }), fromApi(400, "validation_error"));
    await marketing.forms.submit(submission);
    const { records } = await source(marketingSite).data.listRecords("form-submissions");
    const stored = records.find(({ values }) => values.email === email);
    assert.equal(stored.values.form, tourForm.id);
    const snapshot = JSON.parse(stored.values.customFields);
    assert.equal(snapshot.formLabel, tourForm.label);
    assert.deepEqual(snapshot.fields.map(({ key, label, value, optionLabel }) => [key, label, value, optionLabel]), [
      ["groupSize", "Group size", "12", undefined],
      ["time", "Time", "am", "Morning"]
    ]);
    await assert.rejects(publicContent(marketingSite).listRecords("form-submissions"), fromApi(404, "not_found"));
    await assert.rejects(source(otherSite, alphaOnlyToken).data.listRecords("form-submissions"), { status: 403, code: "forbidden" });
  });

  await t.test("the account-only website exposes account operations without forms or commerce", async () => {
    const account = siteClient(accountSite);
    assert.deepEqual((await account.site.features()).features, ["auth"]);
    const email = "account-only@example.test";
    await account.auth.signUp({ name: "Account fixture", email, password: "account-fixture-password" });
    assert.equal((await account.account.get()).customer.email, email);
    await assert.rejects(account.forms.submit({ form: "newsletter", email }), fromApi(404, "feature_disabled"));
    await assert.rejects(account.commerce.products(), fromApi(404, "feature_disabled"));
    await assert.rejects(account.commerce.orders(), fromApi(404, "feature_disabled"));
  });

  await t.test("Source capability changes govern the deployed site's SDK and API operations", async () => {
    const owner = createRestAgencyClient(scopedFetch(null, publishToken));
    const editor = createRestAgencyClient(scopedFetch(null, alphaOnlyToken));
    const selection = [marketingSite.workspace, marketingSite.site];
    const chosen = async (settings) => (({ features, override }) => ({ features, override }))(await settings);
    assert.deepEqual(await chosen(editor.siteFeatures(...selection)), { features: ["forms"], override: null });
    await assert.rejects(editor.updateSiteFeatures(...selection, []), fromApi(403, "forbidden"));
    await assert.rejects(editor.siteFeatures(otherSite.workspace, otherSite.site), fromApi(404, "not_found"));

    // Its form and messages keep forms on.
    await assert.rejects(owner.updateSiteFeatures(...selection, []), fromApi(409, "capability_in_use"));
    assert.deepEqual((await marketing.site.features()).features, ["forms"]);

    const more = ["auth", "commerce", "forms", "order-history"];
    assert.deepEqual(await chosen(owner.updateSiteFeatures(...selection, more)), { features: more, override: more });
    assert.deepEqual((await marketing.site.features()).features, more);
    await marketing.commerce.products();
    assert.deepEqual((await siteClient(accountSite).site.features()).features, ["auth"]);
    assert.deepEqual(await chosen(owner.updateSiteFeatures(...selection, null)), { features: ["forms"], override: null });
    assert.deepEqual((await marketing.site.features()).features, ["forms"]);
    await assert.rejects(marketing.commerce.products(), fromApi(404, "feature_disabled"));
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

  await t.test("explicit project sharing links account and order data but keeps website bearer scopes", async () => {
    const catalogueSite = { workspace: shopSite.workspace, site: "catalogue" };
    const portalSite = { workspace: shopSite.workspace, site: "portal" };
    const isolatedSite = { workspace: shopSite.workspace, site: "unlinked" };
    const registered = createRestAgencyClient(scopedFetch(null, publishToken));
    await registered.createSite(isolatedSite.workspace, { name: "Unlinked site", slug: isolatedSite.site, projectKey: "commerce-services" });
    assert.deepEqual((await siteClient(isolatedSite).site.features()).features, []);
    await registered.updateSiteFeatures(isolatedSite.workspace, isolatedSite.site, ["auth", "order-history"]);
    const catalogue = siteClient(catalogueSite);
    const portal = siteClient(portalSite);
    const isolated = siteClient(isolatedSite);
    assert.deepEqual((await portal.site.features()).features, ["auth", "order-history"]);
    assert.equal((await portal.site.features()).managesShopAccounts, false);

    const email = "project-shopper@example.test";
    const password = "shared-fixture-password";
    const fromPortal = await portal.auth.signUp({ name: "Project Shopper", email, password });
    const fromCatalogue = await catalogue.auth.signIn({ email, password });
    assert.equal(fromPortal.customerId, fromCatalogue.customerId);
    assert.equal(fromPortal.id, fromCatalogue.id);
    assert.equal(fromPortal.site, portalSite.site);
    assert.equal(fromCatalogue.site, catalogueSite.site);
    assert.notEqual(portal.auth.getAccessToken(), catalogue.auth.getAccessToken());
    const separateAccount = await isolated.auth.signUp({ name: "Isolated Shopper", email, password });
    assert.notEqual(separateAccount.id, fromPortal.id);

    await portal.account.update({ name: "Updated project shopper" });
    assert.equal((await catalogue.account.get()).customer.name, "Updated project shopper");
    assert.equal((await isolated.account.get()).customer.name, "Isolated Shopper");
    await assert.rejects(scopedFetch(catalogueSite, portal.auth.getAccessToken())("/auth/account"),
      fromApi(401, "unauthorized"));
    await assert.rejects(scopedFetch(otherSite, portal.auth.getAccessToken())("/auth/account"),
      fromApi(401, "unauthorized"));
    await assert.rejects(portal.commerce.products(), fromApi(404, "feature_disabled"));
    await assert.rejects(scopedFetch(portalSite, publishToken)("/cms/people"), fromApi(404, "feature_disabled"));
    await assert.rejects(source(portalSite).people.listPeople(), { status: 404 });

    const product = { slug: "project-checkout", title: "Project fixture product", price: 20, inventory: 10 };
    await fixture.seedProduct(catalogueSite, product);
    const input = {
      lines: [{ slug: product.slug, quantity: 1 }],
      customer: { name: "Fixture Shopper", email },
      shipping: {
        name: "Fixture Shopper", address: "1 Fixture Road", city: "Fixture City", postalCode: "90210",
        country: "US", method: "domestic"
      },
      paymentMethod: "card"
    };
    await assert.rejects(portal.commerce.checkout(input), fromApi(404, "feature_disabled"));
    const { order } = await catalogue.commerce.checkout(input);
    assert.equal(order.paymentStatus, "paid");
    assert.equal((await portal.commerce.order(order.orderNumber)).order.id, order.id);
    assert.deepEqual((await portal.commerce.orders()).orders.map(({ id }) => id), [order.id]);
    assert.deepEqual((await isolated.commerce.orders()).orders, []);
    await assert.rejects(isolated.commerce.order(order.orderNumber), fromApi(404, "not_found"));

    const guest = siteClient(catalogueSite);
    const guestReceipt = await guest.commerce.checkout(input);
    await assert.rejects(portal.commerce.order(guestReceipt.order.orderNumber), fromApi(404, "not_found"));
    const link = new URL(await fixture.requestPasswordReset(catalogueSite, email), "https://fixture.example.test");
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    assert.ok(token);
    const nextPassword = "new-password-after-reset";
    await guest.auth.resetPassword(token, nextPassword);
    await assert.rejects(portal.commerce.orders(), fromApi(401, "unauthorized"));
    await assert.rejects(catalogue.account.get(), fromApi(401, "unauthorized"));
    await portal.auth.signIn({ email, password: nextPassword });
    await catalogue.auth.signIn({ email, password: nextPassword });
    assert.equal((await portal.commerce.order(order.orderNumber)).order.id, order.id);
    const person = (await source(catalogueSite).people.listPeople()).find((person) => person.email === email);
    assert.ok(person, "the designated store can manage the shared account");
    await source(catalogueSite).people.personAction(person.id, "disable");
    await assert.rejects(portal.commerce.orders(), fromApi(401, "unauthorized"));
    await assert.rejects(catalogue.account.get(), fromApi(401, "unauthorized"));
    assert.equal((await isolated.account.get()).customer.email, email);
  });
});
