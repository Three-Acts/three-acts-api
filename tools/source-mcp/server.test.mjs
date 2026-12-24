import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { connect } from "./test-client.mjs";
import { upload } from "./media.mjs";

test("stdio tools bind a fixed host and session, and reject ambiguous paths", async t => {
  const calls = [];
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, req.headers.authorization, body && JSON.parse(body)]);
    res.end(JSON.stringify({ ok: true, data: { version: 2 } }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const client = await connect(api, "fixture");
  t.after(() => client.close());
  const args = { workspace: "studio", site: "shop" };
  const run = (name, input) => client.callTool({ name, arguments: input });
  assert.equal((await run("create_site", { ...args, name: "Shop" })).isError, false);
  assert.equal((await run("read_site_schema", args)).isError, false);
  const update = { expectedVersion: 2, collections: [{ id: "custom-books", label: "Books", fields: [] }] };
  const confirmed = { ...args, confirm: true };
  assert.equal((await run("update_site_schema", { ...confirmed, ...update })).isError, false);
  assert.deepEqual(calls[2], ["PATCH", "/api/cms/agency/workspaces/studio/sites/shop/schema", "Bearer fixture", update]);
  assert.equal((await run("read_site_schema", { ...args, workspace: "../escape" })).isError, true);
  const field = { key: "level", label: "Level", type: "select" };
  const fields = [
    { ...field, helpText: "How hard it is.", options: [{ value: "easy", label: "Easy" }] },
    ...["image", "file", "video", "link"].map(type => ({ key: type + "Field", label: type, type }))
  ];
  const typed = { ...confirmed, expectedVersion: 3, collections: [{ id: "custom-books", label: "Books", fields }] };
  assert.equal((await run("update_site_schema", typed)).isError, false);
  assert.deepEqual(calls.pop()[3].collections[0].fields, fields);
  const badOption = { id: "custom-books", label: "Books", fields: [{ ...field, options: [{ value: "Not allowed", label: "Easy" }] }] };
  for (const entry of [badOption, { id: "articles" }, { id: "articles", label: "Articles", fields: [] }]) {
    assert.equal((await run("update_site_schema", { ...confirmed, expectedVersion: 2, collections: [entry] })).isError, true);
  }
  assert.equal(calls.length, 3);
});

test("every advertised tool makes its documented scoped request and rejects missing confirmations", async t => {
  const calls = [];
  const secret = "session-fixture-secret";
  const policy = { permissions: ["guide.read"], roles: [{
    id: "reader", label: "Reader", permissions: ["guide.read"], includes: [], assignable: true
  }], signup: ["reader"], products: {}, plans: {} };
  const definition = { key: "slots", label: "Slots", capacity: 3, permission: null, editable: true };
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://fixture.invalid");
    const parsed = body ? JSON.parse(body) : undefined;
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body: parsed });
    if (url.pathname.endsWith("/denied")) {
      res.writeHead(403);
      res.end(JSON.stringify({ ok: false, error: { code: "forbidden", message: "Refused " + secret } }));
      return;
    }
    if (url.pathname.endsWith("/redirect")) {
      res.writeHead(307, { location: "/api/cms/collections" });
      res.end();
      return;
    }
    let data = { sites: [], projects: [], records: [{ id: "entry", modifiedAt: "now", values: { title: "Demo" } }], total: 2 };
    if (url.pathname === "/api/cms/member-policy") data = parsed ? { ...parsed, version: 1 } : { version: 0, policy: null };
    if (url.pathname === "/api/cms/live") data = parsed ? { ...parsed, version: 3 } :
      { configured: true, items: [{ ...definition, version: 2 }] };
    if (url.pathname === "/api/cms/collections") data = [{ id: "custom-books", titleField: "title", fields: [], queuedCount: 0 }];
    if (url.pathname.endsWith("/import") || url.pathname.endsWith("/status")) data = parsed.match ? { records: data.records, unmatched: 0 } : data.records;
    if (url.pathname.endsWith("/assets/file")) data = parsed.mode ? { mode: "bridge" } : { url: "https://media.example/a.csv", size: 1 };
    if (url.pathname.includes("/invitations")) data = { delivery: "link", link: "private-invite", invitationId: "inv" };
    res.end(JSON.stringify({ ok: true, data }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const client = await connect(api, secret);
  t.after(() => client.close());
  const server = client.getServerVersion();
  assert.equal(server.name, "three_acts_source");
  assert.equal(server.title, "Three Acts Source");
  const { tools } = await client.listTools();
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const tested = new Set();
  const run = (name, input) => client.callTool({ name, arguments: input });
  const workspace = { workspace: "studio" };
  const site = { ...workspace, site: "shop" };
  const project = { ...workspace, projectKey: "books" };
  const member = { ...workspace, personId: "p1" };
  const access = { sites: ["shop"], projects: [] };
  const role = "editor";
  const email = "reader@example.org";
  const team = { role, workspaceKeys: ["studio"] };
  const name = "Studio";
  const revision = "983a835a-e959-45ab-8d8b-26ea7b477bbb";
  const target = "production";
  const collectionId = "custom-books";
  const expectedVersion = 2;
  const recordId = "entry";
  const expectedModifiedAt = "now";
  const values = { title: "Updated" };
  const scope = { ...site, collectionId };
  const edit = { ...site, recordId, expectedModifiedAt, values };
  const del = { ...site, recordId, expectedModifiedAt };
  const agency = "/api/cms/agency";
  const ws = agency + "/workspaces/studio";
  const web = ws + "/sites/shop";
  const base = "/api/cms/collections/";
  const records = base + collectionId + "/records";
  const check = async (tool, input, method, path, body) => {
    const entry = byName.get(tool);
    assert.ok(entry, tool);
    const count = calls.length;
    const confirmed = entry.inputSchema.required?.includes("confirm");
    if (confirmed) {
      assert.equal((await run(tool, input)).isError, true, tool);
      assert.equal(calls.length, count);
    }
    const result = await run(tool, confirmed ? { ...input, confirm: true } : input);
    assert.equal(result.isError, false, tool + " " + result.content[0].text);
    assert.ok(!result.content[0].text.includes("private-invite"));
    assert.ok(calls.length > count, tool);
    tested.add(tool);
    const last = calls.at(-1);
    assert.deepEqual([last.method, last.path], [method, path], tool);
    if (body) assert.deepEqual(last.body, body, tool);
    for (const { headers } of calls.slice(count)) {
      assert.equal(headers.authorization, "Bearer " + secret);
      assert.equal(headers["x-site"], path.startsWith(agency) ? undefined : site.site, tool);
      assert.equal(headers["x-workspace"], path.startsWith(agency) ? undefined : site.workspace, tool);
    }
    if (method !== "GET") assert.equal(entry.annotations.readOnlyHint, tool === "check_site_availability", tool);
    return JSON.parse(result.content[0].text);
  };
  await check("list_workspaces", {}, "GET", agency + "/workspaces");
  await check("create_workspace", { slug: "studio", name }, "POST", agency + "/workspaces");
  for (const tool of ["get_workspace", "list_sites", "list_projects"]) await check(tool, workspace, "GET", ws);
  await check("update_workspace", { ...workspace, name }, "PATCH", ws, { name });
  await check("delete_workspace", workspace, "DELETE", ws);
  await check("create_project", { ...workspace, slug: "books", name }, "POST", ws + "/projects", { slug: "books", name });
  await check("rename_project", { ...project, name }, "PATCH", ws + "/projects/books", { name });
  await check("get_project_sharing", project, "GET", ws + "/projects/books/sharing");
  await check("create_site", { ...site, name, siteUrl: "https://shop.example" }, "POST", ws + "/sites", { slug: "shop", name, siteUrl: "https://shop.example" });
  await check("check_site_availability", site, "POST", ws + "/sites/availability", { slug: "shop" });
  await check("create_site", { ...site, name, visibility: "public", confirm: true }, "POST", ws + "/sites", { slug: "shop", name, visibility: "public", confirm: true });
  await check("retry_site_setup", site, "POST", web + "/provision", { confirm: true });
  await check("delete_site", site, "DELETE", web);
  await check("get_site_features", site, "GET", web + "/features");
  await check("set_site_features", { ...site, features: ["analytics"] }, "PATCH", web + "/features", { features: ["analytics"] });
  await check("read_site_schema", site, "GET", web + "/schema");
  await check("update_site_schema", { ...site, expectedVersion, collections: [] }, "PATCH", web + "/schema");
  for (const kind of ["collection", "field"]) {
    const input = { expectedVersion, collectionId, ...(kind === "field" && { fieldKey: "pages" }) };
    await check("delete_" + kind, { ...site, ...input }, "POST", web + "/schema/remove", { ...input, kind, confirm: true });
  }
  const members = "/api/cms/member-policy";
  const live = "/api/cms/live";
  assert.deepEqual(await check("read_member_policy", site, "GET", members), { version: 0, policy: null, resources: [] });
  assert.deepEqual(await check("set_member_policy", { ...site, expectedVersion: 0, policy }, "PUT", members,
    { version: 0, policy: { ...policy, resources: [] } }), { version: 1 });
  assert.deepEqual(await check("list_live_definitions", site, "GET", live),
    { configured: true, items: [{ ...definition, version: 2 }] });
  assert.deepEqual(calls.at(-1).query, { definitions: "1" });
  const value = { amount: 4 };
  assert.deepEqual(await check("set_live_definition", { ...site, expectedVersion, ...definition, value }, "PUT", live,
    { ...definition, value, version: 2 }), { key: definition.key, version: 3 });
  for (const tool of ["set_member_policy", "set_live_definition"]) {
    assert.ok(byName.get(tool).inputSchema.required.includes("confirm"));
    assert.equal(byName.get(tool).annotations.destructiveHint, true);
  }
  await check("list_members", workspace, "GET", ws + "/members");
  await check("invite_editor", { ...workspace, email, ...access }, "POST", ws + "/invitations/scoped", { email, role, access });
  await check("invite_workspace_member", { ...workspace, email, role }, "POST", ws + "/invitations", { email, role });
  await check("restrict_editor", { ...member, ...access }, "PATCH", ws + "/members/p1/access", { access });
  await check("grant_workspace_access", member, "PATCH", ws + "/members/p1/access", { access: null });
  await check("set_member_role", { ...member, role }, "PATCH", ws + "/members/p1", { role });
  await check("remove_member", member, "DELETE", ws + "/members/p1");
  await check("list_team", {}, "GET", agency + "/team");
  await check("invite_teammate", { ...team, email }, "POST", agency + "/team/invitations", { ...team, email });
  await check("update_teammate", { ...team, personId: "p1" }, "PATCH", agency + "/team/people/p1", team);
  await check("update_teammate", { role: "admin", workspaceKeys: [], personId: "p1" }, "PATCH", agency + "/team/people/p1", { role: "admin" });
  await check("remove_teammate", { personId: "p1" }, "DELETE", agency + "/team/people/p1");
  await check("resend_invitation", { invitationId: "inv" }, "POST", agency + "/invitations/inv/resend");
  await check("revoke_invitation", { invitationId: "inv" }, "DELETE", agency + "/invitations/inv");

  await check("list_collections", site, "GET", "/api/cms/collections");
  await check("list_items", { ...scope, search: "a & b", offset: 1 }, "GET", records);
  assert.deepEqual(calls.at(-1).query, { limit: "10", offset: "1", search: "a & b" });
  await check("get_item", { ...scope, recordId }, "GET", records + "/entry");
  await check("create_item", { ...scope, values }, "POST", records, { values });
  const patch = { record: { id: recordId, values, publishStatus: "draft" }, expectedModifiedAt };
  await check("update_item", { ...edit, collectionId }, "PUT", records + "/entry", patch);
  assert.equal(calls.at(-1).query.strictFields, "1");
  await check("delete_item", { ...del, collectionId }, "DELETE", records + "/entry");
  assert.equal(calls.at(-1).query.expectedModifiedAt, expectedModifiedAt);
  assert.equal((await check("export_items", scope, "GET", records)).nextOffset, 1);
  assert.equal(calls.at(-1).query.purpose, "export");
  const batch = { match: "slug", rows: [{ slug: "a", ...values }] };
  await check("import_items", { ...scope, ...batch }, "POST", base + collectionId + "/import", batch);
  const status = { recordIds: [recordId], publishStatus: "queued_to_publish" };
  await check("set_item_status", { ...scope, ...status }, "POST", base + collectionId + "/status", status);
  for (const [noun, collection, read] of [["page", "page-settings", "list_pages"], ["site_settings", "site-settings", "get_site_settings"], ["asset", "media-library", "list_assets"]]) {
    const path = base + collection + "/records";
    await check(read, site, "GET", path);
    if (noun === "page") assert.equal(calls.at(-1).query.pageRoutes, "1");
    if (noun !== "asset") await check("create_" + noun, { ...site, values }, "POST", path, { values });
    await check("update_" + noun, edit, "PUT", path + "/entry", patch);
    if (noun !== "site_settings") await check("delete_" + noun, del, "DELETE", path + "/entry");
  }
  const media = { ...site, data: "YQ==", fileName: "a.csv", contentType: "text/csv" };
  await check("upload_asset", { ...media, assetName: "Sample" }, "POST", base + "media-library/records");
  assert.equal(calls.at(-3).body.mode, "prepare");
  assert.equal(calls.at(-2).body.size, 1);
  assert.equal(calls.at(-1).body.values.file, "https://media.example/a.csv");
  await check("replace_asset", { ...media, recordId, expectedModifiedAt }, "PUT", base + "media-library/records/entry");
  await check("list_versions", site, "GET", "/api/cms/history");
  await check("get_version", { ...scope, revision }, "GET", "/api/cms/history");
  await check("restore_item_version", { ...scope, revision, recordId, expectedModifiedAt }, "POST", "/api/cms/history",
    { revision, recordId, collectionId, expectedModifiedAt, confirm: true });

  await check("get_publishing", site, "GET", "/api/cms/publishing");
  const { reviewed } = await check("review_queue", scope, "GET", records);
  assert.deepEqual(reviewed, [{ collectionId, modifiedAt: "now", id: recordId }]);
  await check("publish_site", { ...site, reviewed, target }, "POST", "/api/cms/publish", { reviewed, target });
  await check("prepare_deployment", { ...site, target }, "GET", "/api/deploy");
  await check("deploy_site", { ...site, target, revision }, "POST", "/api/deploy", { target, revision });
  await check("get_deployment_status", { ...site, target, revision, id: "dpl_Ab12" }, "GET", "/api/deploy-status");
  const domain = { ...site, name: "books.example" };
  const domains = "/api/cms/publishing/domains";
  await check("add_domain", domain, "POST", domains, { name: domain.name });
  await check("remove_domain", domain, "DELETE", domains + "/" + domain.name);
  for (const [tool, action] of [["verify_domain", "verify"], ["set_primary_domain", "primary"], ["reconcile_domain", "reconcile"]]) {
    await check(tool, domain, "POST", domains + "/" + domain.name + "/" + action);
  }
  const user = { ...site, personId: revision };
  const users = "/api/cms/people";
  await check("list_site_users", site, "GET", users);
  await check("get_site_user", user, "GET", users + "/" + revision);
  await check("delete_site_user", user, "DELETE", users + "/" + revision);
  await check("manage_site_user", { ...user, action: "invite" }, "POST", users + "/" + revision + "/invite");
  await check("import_site_users", { ...site, people: [{ email, name }] }, "POST", users + "/import");
  await check("invite_site_users", { ...site, ids: [revision] }, "POST", users + "/invite");
  assert.deepEqual([...tested].sort(), [...byName.keys()].sort());

  const count = calls.length;
  for (const [tool, input] of [
    ["get_item", { ...scope, recordId: "../escape" }], ["update_item", { ...scope, recordId, values }],
    ["add_domain", { ...site, name: "a.test/path", confirm: true }], ["create_item", { ...scope, values: { constructor: "bad" } }],
    ["list_items", { ...scope, extra: "unknown" }], ["list_items", { ...scope, limit: 0 }],
    ["invite_editor", { ...workspace, email, confirm: true }], ["publish_site", { ...site, target, reviewed: [], confirm: true }],
    ["upload_asset", { ...media, assetName: "Test", data: "!", confirm: true }]
  ]) assert.equal((await run(tool, input)).isError, true, tool);
  assert.equal(calls.length, count);
  const denied = await run("get_item", { ...scope, recordId: "denied" });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).status, 403);
  assert.ok(!JSON.stringify(denied).includes(secret));
  assert.equal((await run("get_item", { ...scope, recordId: "redirect" })).isError, true);
  assert.equal(calls.length, count + 2);
});

test("direct upload is bound to R2, strips credentials and blocks redirects", async t => {
  const asset = { url: "https://media.example/a.csv", size: 1 };
  const args = { data: "YQ==", fileName: "a.csv", contentType: "text/csv" };
  const prepare = uploadUrl => async () => ({ mode: "direct", uploadUrl, asset,
    headers: { Authorization: "never", Cookie: "never", "Content-Type": "text/csv", "If-None-Match": "*" } });
  const put = t.mock.method(globalThis, "fetch", async (_, init) => {
    assert.equal(init.method, "PUT");
    assert.equal(init.redirect, "error");
    assert.deepEqual(Object.fromEntries(init.headers), { "content-type": "text/csv", "if-none-match": "*" });
    assert.equal(init.body.toString(), "a");
    return new Response(null, { status: 200 });
  });
  for (const url of ["http://a.r2.cloudflarestorage.com/file", "https://r2.cloudflarestorage.com.bad.test/file"]) {
    await assert.rejects(upload(prepare(url), args), /Unexpected/);
  }
  assert.equal(put.mock.callCount(), 0);
  assert.deepEqual(await upload(prepare("https://a.r2.cloudflarestorage.com/file"), args), asset);
  assert.equal(put.mock.callCount(), 1);
});

/** A fixture API with one large editorial queue, as an agent meets it. */
async function bigQueue(t) {
  const body = "## Heading\n\n" + "A long paragraph of article copy. ".repeat(140);
  const records = Array.from({ length: 30 }, (_, i) => ({ id: "a" + i, publishStatus: "queued_to_publish", createdAt: "then", modifiedAt: "m" + i,
    values: { title: "Article " + i, body, readingTime: 4 }, liveValues: { title: "Old " + i, body } }));
  const collections = [{ id: "articles", label: "Articles", tableName: "articles", titleField: "title", queuedCount: 30, count: 30,
    listColumns: [{ key: "title", width: 320 }], fields: [{ key: "body", label: "Body", type: "textarea", format: "rich-text", column: "body", size: "long" }] },
  { id: "authors", label: "Authors", tableName: "authors", titleField: "name", queuedCount: 0, count: 1, listColumns: [], fields: [] }];
  const calls = [];
  const api = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url, "http://fixture.invalid");
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: text ? JSON.parse(text) : undefined });
    let data = records[0];
    if (url.pathname === "/api/cms/collections") data = collections;
    else if (url.pathname.endsWith("/records") && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? records.length);
      data = { records: records.slice(0, limit), total: records.length };
    } else if (url.pathname.endsWith("/status")) data = records;
    else if (url.pathname.endsWith("/import")) data = JSON.parse(text).match ? { records, unmatched: 2 } : records;
    res.end(JSON.stringify({ ok: true, data }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const client = await connect(api, "fixture");
  t.after(() => client.close());
  const site = { workspace: "studio", site: "shop" };
  const run = async (name, input) => {
    const result = await client.callTool({ name, arguments: { ...site, ...input } });
    return { ...result, text: result.content[0].text };
  };
  const ok = async (name, input) => {
    const result = await run(name, input);
    assert.equal(result.isError, false, result.text);
    return { ...JSON.parse(result.text), text: result.text, data: JSON.parse(result.text) };
  };
  return { client, run, ok, calls, records, body };
}

test("publish tools answer briefly and never pass a shortened value off as the real one", async t => {
  const { run, ok, calls, body, records } = await bigQueue(t);
  const queue = await ok("review_queue", {});
  assert.deepEqual(Object.keys(queue.data).slice(0, 4), ["total", "collections", "reviewed", "offset"]);
  assert.deepEqual(queue.reviewed, records.map(({ id, modifiedAt }) => ({ collectionId: "articles", id, modifiedAt })));
  assert.ok(queue.text.length < 40000, "review_queue was " + queue.text.length);
  const [first] = queue.items;
  assert.equal(first.values.title, "Article 0");
  assert.ok(!("body" in first.values));
  assert.match(first.shortenedValues.body, /\[shortened by Source: \d+ characters/);

  const full = await ok("review_queue", { includeValues: true, limit: 2, offset: 0 });
  assert.equal(full.items.length, 2);
  assert.equal(full.items[0].values.body, body);
  assert.equal(full.nextOffset, 2);
  assert.equal(full.reviewed.length, 30);

  // Another editor changes an item from page 1 between the reads. A later page
  // must not hand out a list that approves the version nobody inspected.
  records[0].modifiedAt = "changed";
  const later = await ok("review_queue", { limit: 2, offset: 2 });
  assert.ok(!("reviewed" in later), "page 2 returned a reviewed list");
  assert.equal(later.total, 30);
  assert.equal(queue.reviewed[0].modifiedAt, "m0");
  records[0].modifiedAt = "m0";

  const list = await ok("list_items", { collectionId: "articles" });
  assert.equal(calls.at(-1).query.limit, "10");
  assert.ok(list.text.length < 10000, "list_items was " + list.text.length);
  assert.ok(!("body" in list.records[0].values) && !("liveValues" in list.records[0]));
  assert.match(list.records[0].shortenedValues.body, /shortened by Source/);
  assert.equal((await ok("list_items", { collectionId: "articles", includeValues: true })).records[0].values.body, body);
  assert.equal((await ok("get_item", { collectionId: "articles", recordId: "a0" })).values.body, body);
  assert.equal((await ok("export_items", { collectionId: "articles" })).rows[0].body, body);

  const summary = { id: "a0", title: "Article 0", publishStatus: "queued_to_publish", modifiedAt: "m0" };
  const status = await ok("set_item_status", { collectionId: "articles", recordIds: ["a0"], publishStatus: "draft", confirm: true });
  assert.deepEqual(status.data[0], summary);
  const imported = await ok("import_items", { collectionId: "articles", rows: [{ title: "x" }], confirm: true });
  assert.deepEqual(imported.data[0], summary);
  const matched = await ok("import_items", { collectionId: "articles", rows: [{ title: "x" }], match: "slug", confirm: true });
  assert.deepEqual([matched.records[0], matched.unmatched], [summary, 2]);

  // Writing a preview back over the article is refused before it reaches the API.
  const before = calls.length;
  const preview = list.records[0].shortenedValues.body;
  for (const [name, input] of [
    ["update_item", { collectionId: "articles", recordId: "a0", expectedModifiedAt: "m0", values: { body: preview } }],
    ["create_item", { collectionId: "articles", values: { body: "Intro " + preview } }],
    ["import_items", { collectionId: "articles", rows: [{ body: preview }], confirm: true }]
  ]) assert.equal((await run(name, input)).isError, true, name);
  assert.equal(calls.length, before);
});

test("import_items can copy linked images, and only when inserting", async t => {
  const { run, ok, calls } = await bigQueue(t);
  const rows = [{ title: "x", coverImage: "https://images.example/a.jpg" }];
  await ok("import_items", { collectionId: "articles", rows, downloadImages: true, confirm: true });
  assert.equal(calls.at(-1).body.downloadImages, true);
  const before = calls.length;
  assert.equal((await run("import_items", { collectionId: "articles", rows, downloadImages: true, match: "slug", confirm: true })).isError, true);
  assert.equal(calls.length, before);
});

test("list_collections keeps what an agent needs and can return one collection", async t => {
  const { ok, run } = await bigQueue(t);
  const all = await ok("list_collections", {});
  assert.deepEqual(all.data.map(c => c.id), ["articles", "authors"]);
  assert.deepEqual(all.data[0].fields[0], { key: "body", label: "Body", type: "textarea", format: "rich-text" });
  assert.ok(!all.text.includes("listColumns") && !all.text.includes("tableName"));
  assert.deepEqual((await ok("list_collections", { collectionId: "authors" })).data.map(c => c.id), ["authors"]);
  assert.equal((await run("list_collections", { collectionId: "nope" })).isError, true);
});

test("agents are told the rich-text format, and risky tools ask before acting", async t => {
  const { client, ok, calls } = await bigQueue(t);
  const { tools } = await client.listTools();
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  assert.match(client.getInstructions(), /HTML .*shows as text/);
  for (const name of ["create_item", "update_item", "import_items"]) {
    for (const part of ["## ", "### ", "[text](", "HTML"]) assert.ok(byName.get(name).description.includes(part), name + " " + part);
  }
  for (const name of ["restrict_editor", "update_site_schema", "delete_collection", "set_site_features"]) {
    assert.ok(byName.get(name).inputSchema.required.includes("confirm"), name);
  }
  assert.match(byName.get("delete_item").description, /reference fields.*even with deleteReferenced/);
  const item = { collectionId: "authors", recordId: "a0", expectedModifiedAt: "m0", confirm: true };
  await ok("delete_item", item);
  assert.equal(calls.at(-1).query.referenceCheck, "1");
  await ok("delete_item", { ...item, deleteReferenced: true });
  assert.equal(calls.at(-1).query.referenceCheck, undefined);
});

test("large updates and queues are bounded, long imports are waited for, and exports can be imported again", async t => {
  const calls = [];
  const collections = [{ id: "articles", titleField: "title", fields: [
    { key: "title" }, { key: "readingTime", computed: {} }, { key: "importedFrom", readOnly: true }, { key: "assetId", type: "readonly" }
  ] }, { id: "orders", recordSource: "site", fields: [{ key: "total", readOnly: true }] }];
  const row = { title: "A", readingTime: 1, importedFrom: "", assetId: "x", total: 5 };
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://fixture.invalid");
    if (body) calls.push(url.pathname);
    let data = collections;
    if (url.pathname.endsWith("/records")) data = { records: [{ id: "a", values: row }], total: 1 };
    if (url.pathname.endsWith("/import")) data = { records: [], unmatched: 0 };
    res.end(JSON.stringify({ ok: true, data }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const client = await connect(api, "fixture");
  t.after(() => client.close());
  const run = async (name, args) => {
    const result = await client.callTool({ name, arguments: { workspace: "studio", site: "shop", ...args } });
    return { isError: result.isError, text: result.content[0].text };
  };
  const rows = count => Array.from({ length: count }, () => ({ title: "x" }));
  const matched = { collectionId: "articles", match: "slug", confirm: true };
  const refused = await run("import_items", { ...matched, rows: rows(201) });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /at most 200 rows/);
  assert.equal((await run("set_item_status", { collectionId: "articles", recordIds: Array.from({ length: 1001 }, (_, i) => "a" + i), publishStatus: "draft", confirm: true })).isError, true);
  assert.equal(calls.length, 0);
  assert.equal((await run("import_items", { ...matched, rows: rows(200) })).isError, false);

  const exported = async collectionId => JSON.parse((await run("export_items", { collectionId })).text).rows;
  assert.deepEqual(await exported("articles"), [{ title: "A", total: 5 }]);
  // Orders can't be created or re-imported whole, so their export is complete.
  assert.deepEqual(await exported("orders"), [row]);
});

test("an update import is given as long as an image import", async t => {
  const limits = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", ms => { limits.push(ms); return real(ms); });
  const { registerTools } = await import("./client.mjs");
  const transport = async () => new Response(JSON.stringify({ ok: true, data: {} }));
  const { request } = registerTools({}, { token: "fixture", origin: "http://127.0.0.1", transport });
  for (const body of [{ rows: [], match: "slug" }, { rows: [] }]) await request(undefined, "/api/cms/collections/a/import", "POST", body);
  assert.deepEqual(limits, [150000, 30000]);
});

test("agency setup preserves private resources, redacts responses and refuses stale or ambiguous edits", async t => {
  const scope = { workspace: "studio", site: "shop" };
  const policy = {
    permissions: ["guide.read"],
    roles: [{ id: "reader", label: "Reader", permissions: ["guide.read"], includes: [], assignable: false }],
    signup: [], plans: { "monthly-v1": "reader" }, products: { "e71fd4d1-335e-43e2-a50c-ee098d1d6400": "reader" }
  };
  const ownerId = "2940cb3f-7f75-4b11-828a-43180ada890b";
  const secret = "hidden-body";
  const resources = [{ key: "guide", permission: "guide.read", ownerId, content: { body: secret } }];
  const definition = { key: "guide", label: "Guide", capacity: null, permission: "guide.read", editable: false };
  const calls = [];
  let status = 200;
  let current = { version: 2, policy: { ...policy, resources } };
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, body && JSON.parse(body)]);
    res.writeHead(status);
    if (status !== 200) {
      res.end(JSON.stringify({ ok: false, error: { message: secret, code: secret, details: { resources } } }));
      return;
    }
    const item = { ...definition, version: 3, value: secret };
    let data = req.url === "/api/cms/live?definitions=1" ? { configured: true, items: [item] } : item;
    if (req.url === "/api/cms/member-policy") data = body ? { ...JSON.parse(body), version: 3 } : current;
    res.end(JSON.stringify({ ok: true, data }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  const client = await connect(api, "agency-session");
  t.after(() => client.close());
  const run = async (name, input = {}, refused = false) => {
    const result = await client.callTool({ name, arguments: { ...scope, ...input } });
    assert.equal(result.isError, refused, name);
    const text = result.content[0].text;
    assert.ok(!text.includes(secret) && !text.includes(ownerId), name);
    return text;
  };
  assert.deepEqual(JSON.parse(await run("read_member_policy")), {
    version: 2, policy, resources: [{ key: "guide", permission: "guide.read", owned: true }]
  });
  const change = { confirm: true, expectedVersion: 2, policy: { ...policy, signup: ["reader"] } };
  assert.deepEqual(JSON.parse(await run("set_member_policy", change)), { version: 3 });
  assert.deepEqual(calls.at(-1), ["PUT", "/api/cms/member-policy", { version: 2, policy: { ...change.policy, resources } }]);
  assert.deepEqual(JSON.parse(await run("list_live_definitions")), {
    configured: true, items: [{ ...definition, version: 3 }]
  });
  const live = { ...definition, expectedVersion: 2, value: secret, confirm: true };
  assert.deepEqual(JSON.parse(await run("set_live_definition", live)), { key: "guide", version: 3 });
  const count = calls.length;
  await run("set_member_policy", { ...change, policy: { ...policy, resources: [] } }, true);
  await run("set_member_policy", { ...change, confirm: false }, true);
  await run("set_member_policy", { ...change, policy: { ...policy, products: { [ownerId.toUpperCase()]: "reader" } } }, true);
  await run("set_live_definition", { ...live, permission: undefined }, true);
  await run("set_live_definition", { ...live, value: undefined }, true);
  assert.equal(calls.length, count);
  assert.equal(JSON.parse(await run("set_member_policy", { ...change, expectedVersion: 1 }, true)).status, 409);
  current = { version: 2, policy };
  await run("set_member_policy", change, true);
  assert.deepEqual(calls.slice(count).map(([method]) => method), ["GET", "GET"]);

  status = 403;
  for (const [tool, args] of [["read_member_policy"], ["list_live_definitions"], ["set_member_policy", change], ["set_live_definition", live]]) {
    const error = JSON.parse(await run(tool, args, true));
    assert.equal(error.status, 403);
    assert.equal(error.code, "forbidden");
  }
  status = 409;
  assert.equal(JSON.parse(await run("set_live_definition", live, true)).code, "conflict");
});
