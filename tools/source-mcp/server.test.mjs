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
  assert.equal((await run("update_site_schema", { ...args, ...update })).isError, false);
  assert.deepEqual(calls[2], ["PATCH", "/api/cms/agency/workspaces/studio/sites/shop/schema", "Bearer fixture", update]);
  assert.equal((await run("read_site_schema", { ...args, workspace: "../escape" })).isError, true);
  const field = { key: "level", label: "Level", type: "select" };
  const fields = [
    { ...field, helpText: "How hard it is.", options: [{ value: "easy", label: "Easy" }] },
    ...["image", "file", "video", "link"].map(type => ({ key: type + "Field", label: type, type }))
  ];
  const typed = { ...args, expectedVersion: 3, collections: [{ id: "custom-books", label: "Books", fields }] };
  assert.equal((await run("update_site_schema", typed)).isError, false);
  assert.deepEqual(calls.pop()[3].collections[0].fields, fields);
  const badOption = { id: "custom-books", label: "Books", fields: [{ ...field, options: [{ value: "Not allowed", label: "Easy" }] }] };
  for (const entry of [badOption, { id: "articles" }, { id: "articles", label: "Articles", fields: [] }]) {
    assert.equal((await run("update_site_schema", { ...args, expectedVersion: 2, collections: [entry] })).isError, true);
  }
  assert.equal(calls.length, 3);
});

test("every advertised tool makes its documented scoped request and rejects missing confirmations", async t => {
  const calls = [];
  const secret = "session-fixture-secret";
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
  assert.deepEqual(calls.at(-1).query, { limit: "25", offset: "1", search: "a & b" });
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
