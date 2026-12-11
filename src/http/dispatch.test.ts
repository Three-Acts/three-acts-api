import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import handler from "../../api/index.js";
import project from "../../vercel.json" with { type: "json" };

test("one deployment entry receives both nested platform routes and the enquiry contract", async (t) => {
  const routing = project.routes[0];
  const edgeMatch = new RegExp(routing.src);
  for (const path of ["/api/auth/sign-in", "/api/cms/collections/articles/records", "/api/enquiries"]) {
    const match = edgeMatch.exec(path);
    assert.equal(routing.dest, "/api/index");
    assert.equal(routing.transforms[0].args.replace("$endpoint", match?.groups?.endpoint ?? ""), path);
  }
  assert.equal(edgeMatch.test("/other/api/enquiries"), false);

  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;

  const call = (path: string, options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}) => new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: unknown;
  }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, ...options }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (part: Buffer) => chunks.push(part));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode!, headers: res.headers, body: text && JSON.parse(text) });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(options.body);
  });

  const host = { Host: "api.threeacts.dev" };
  const legacy = await call("/api/health", { headers: host });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers["cache-control"], "no-store");
  assert.deepEqual(legacy.body, { ok: true });
  const wrongMethod = await call("/api/health", { method: "POST", headers: host });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, "GET");
  assert.deepEqual(wrongMethod.body, { ok: false });

  const health = await call("/api/platform-health", { headers: host });
  assert.equal(health.status, 200);
  assert.equal((health.body as { data: { status?: string } }).data.status, "healthy");
  assert.deepEqual(await call("/api/site/features").then((res) => res.status), 200);

  const allowedOrigin = { Origin: "https://www.threeacts.dev" };
  const preflight = await call("/api/enquiries", { method: "OPTIONS", headers: allowedOrigin });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-headers"], "Content-Type, Idempotency-Key");
  const malformed = await call("/api/enquiries", {
    method: "POST",
    headers: { ...allowedOrigin, "Content-Type": "application/json" },
    body: "{"
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.body, { ok: false, error: "invalid_enquiry" });
  const blocked = await call("/api/enquiries", {
    method: "POST",
    headers: { Origin: "https://unrelated.example", "Content-Type": "application/json" },
    body: "{"
  });
  assert.equal(blocked.status, 403);
  assert.deepEqual(blocked.body, { ok: false, error: "origin_not_allowed" });

  const upload = await call("/api/cms/collections/articles/assets/coverImage", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workspace": "default", "X-Site": "main" },
    body: JSON.stringify({ data: Buffer.alloc(4 * 1024 * 1024).toString("base64") })
  });
  assert.equal(upload.status, 400);
  assert.deepEqual(upload.body, { ok: false, error: { code: "validation", message: "fileName is required." } });

  const maliciousRewrite = await call("/api/unknown", {
    headers: { "X-Forwarded-Host": "api.threeacts.dev", "X-Three-Acts-Route": "/api/health" }
  });
  assert.equal(maliciousRewrite.status, 404);
  const malformedPath = await call("/api/shop/products/%not-a-byte");
  assert.equal(malformedPath.status, 400);
  assert.equal((malformedPath.body as { error: { code: string } }).error.code, "invalid_path");
});
