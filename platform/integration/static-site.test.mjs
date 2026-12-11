import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { marketingArticle, marketingSite, startFixture } from "./fixture.mjs";

const run = promisify(execFile);
const defaultWebCheckout = fileURLToPath(new URL("../../../three-acts-web/", import.meta.url));
const builtOrigin = "https://marketing.example.test";
const omittedPages = ["/shop", "/cart", "/checkout", "/account", "/sign-in", "/sign-up"];
const ignoredEntries = new Set([".git", "node_modules", "dist", ".astro", ".vercel", "coverage", ".playwright-cli"]);

async function serveHtml(output) {
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const file = resolve(output, `.${pathname}`, "index.html");
    if (!file.startsWith(output + sep)) {
      response.writeHead(404).end();
      return;
    }

    try {
      const html = await readFile(file);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    } catch (error) {
      const missing = error.code === "ENOENT" || error.code === "ENOTDIR";
      response.writeHead(missing ? 404 : 500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()))
  };
}

async function runNpm(args, cwd, env = process.env) {
  try {
    await run("npm", args, {
      cwd,
      env: { ...env, PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter) },
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024
    });
  } catch (error) {
    throw new Error(`${error.message}\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error });
  }
}

test("an API-backed marketing site serves published HTML after the shared API stops", { timeout: 180_000 }, async (t) => {
  const temp = await mkdtemp(resolve(tmpdir(), "three-acts-marketing-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const web = resolve(temp, "web");
  await cp(process.env.THREE_ACTS_WEB_CHECKOUT ?? defaultWebCheckout, web, {
    recursive: true,
    filter: (source) => {
      const name = basename(source);
      return !ignoredEntries.has(name) && !name.startsWith(".env");
    }
  });
  await runNpm(["ci", "--no-audit", "--no-fund"], web);

  const fixture = await startFixture();
  t.after(() => fixture.close());
  await fixture.seedArticle(marketingSite, marketingArticle);
  const mainTitle = "Marketing copy owned by the main site";
  await fixture.seedArticle({ workspace: marketingSite.workspace, site: "main" }, {
    ...marketingArticle,
    title: mainTitle
  });

  await runNpm(["run", "build"], web, {
    ...process.env,
    SITE_PRESET: "marketing",
    CONTENT_SOURCE: "api",
    API_ORIGIN: fixture.origin,
    CONTENT_API_ORIGIN: fixture.origin,
    PUBLIC_API_URL: "",
    PUBLIC_WORKSPACE: marketingSite.workspace,
    PUBLIC_SITE: marketingSite.site,
    PUBLIC_MEDIA_ORIGIN: "https://media.example.test",
    VITE_SITE_URL: builtOrigin
  });

  await fixture.stopApi();
  await assert.rejects(fetch(`${fixture.origin}/api/health`, { signal: AbortSignal.timeout(3_000) }));

  const output = resolve(web, "dist");
  const server = await serveHtml(output);
  t.after(() => server.close());
  const home = await fetch(server.origin);
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /<main\b/);
  assert.doesNotMatch(homeHtml, /<astro-island\b[^>]*component-url="[^"]*(?:cart-button|account-link)/i);

  const articlePath = `/blog/${marketingArticle.slug}`;
  const article = await fetch(server.origin + articlePath);
  assert.equal(article.status, 200);
  const html = await article.text();
  assert.ok(html.includes(marketingArticle.title), "built article includes the selected site's published title");
  assert.ok(html.includes(marketingArticle.body), "built article includes editorial text without runtime API access");
  assert.ok(!html.includes(mainTitle), "the main site's record with the same slug did not reach the secondary site");
  assert.ok(html.includes(`${builtOrigin}${articlePath}`), "article includes the configured canonical origin");

  const sitemap = await readFile(resolve(output, "sitemap.xml"), "utf8");
  assert.ok(sitemap.includes(`${builtOrigin}${articlePath}`));
  for (const path of omittedPages) {
    assert.ok(!sitemap.includes(`${builtOrigin}${path}`), `${path} should be absent from the marketing sitemap`);
  }

  const omittedStatuses = await Promise.all(omittedPages.map(async (path) => {
    const response = await fetch(server.origin + path);
    await response.arrayBuffer();
    return [path, response.status];
  }));
  assert.deepEqual(omittedStatuses, omittedPages.map((path) => [path, 404]));
});
