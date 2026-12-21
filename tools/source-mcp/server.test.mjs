import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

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
  const client = new Client({ name: "integration", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("server.mjs", import.meta.url))],
    env: { SOURCE_SESSION_TOKEN: "fixture", SOURCE_API_ORIGIN: "http://127.0.0.1:" + api.address().port }
  }));
  t.after(() => client.close());
  const args = { workspace: "studio", site: "shop" };
  const run = (name, input) => client.callTool({ name, arguments: input });
  assert.equal((await run("create_site", { ...args, name: "Shop" })).isError, false);
  assert.equal((await run("read_site_schema", args)).isError, false);
  const update = { expectedVersion: 2, collections: [{ id: "custom-books", label: "Books", fields: [] }] };
  assert.equal((await run("update_site_schema", { ...args, ...update })).isError, false);
  assert.deepEqual(calls[2], ["PATCH", "/api/cms/agency/workspaces/studio/sites/shop/schema", "Bearer fixture", update]);
  assert.equal((await run("read_site_schema", { ...args, workspace: "../escape" })).isError, true);
  for (const entry of [{ id: "articles" }, { id: "articles", label: "Articles", fields: [] }]) {
    assert.equal((await run("update_site_schema", { ...args, expectedVersion: 2, collections: [entry] })).isError, true);
  }
  assert.equal(calls.length, 3);
});
