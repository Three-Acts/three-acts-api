import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { accountSite, marketingArticle, marketingSite, shopSite, startFixture } from "./fixture.mjs";

const run = promisify(execFile);
const defaultWebCheckout = fileURLToPath(new URL("../../three-acts-web/", import.meta.url));
const defaultSourceCheckout = fileURLToPath(new URL("../../three-acts-source/", import.meta.url));
const ignoredEntries = new Set([".git", "node_modules", "dist", ".astro", ".platform", ".vercel", "coverage", ".playwright-cli"]);
const storefrontPages = ["/shop", "/cart", "/checkout"];
const accountPages = ["/account", "/account/password", "/sign-in", "/sign-up"];
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".xml": "application/xml"
};

async function serveWebsite(output) {
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const file = resolve(output, `.${pathname}`, extname(pathname) ? "" : "index.html");
    if (!file.startsWith(output + sep)) {
      response.writeHead(404).end();
      return;
    }

    try {
      const data = await readFile(file);
      response.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" }).end(data);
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

async function runCommand(command, args, cwd, env = process.env) {
  try {
    await run(command, args, {
      cwd,
      env: { ...env, PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter) },
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024
    });
  } catch (error) {
    throw new Error(`${error.message}\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error });
  }
}

async function buildWebsite(web, output, identity, apiOrigin, siteOrigin, vars = {}) {
  const env = {
    ...process.env,
    CONTENT_SOURCE: "api",
    API_ORIGIN: apiOrigin,
    CONTENT_API_ORIGIN: apiOrigin,
    PUBLIC_API_URL: apiOrigin + "/api",
    PUBLIC_WORKSPACE: identity.workspace,
    PUBLIC_SITE: identity.site,
    PUBLIC_MEDIA_ORIGIN: "https://media.example.test",
    VITE_SITE_URL: siteOrigin
  };
  delete env.SITE_PRESET;
  delete env.SITE_FEATURES;
  await runCommand("npm", ["run", "build", "--", "--outDir", output], web, { ...env, ...vars });
}

async function assertOmittedPages(origin, paths) {
  const statuses = await Promise.all(paths.map(async (path) => {
    const response = await fetch(origin + path);
    await response.arrayBuffer();
    return [path, response.status];
  }));
  assert.deepEqual(statuses, paths.map((path) => [path, 404]));
}

async function assertNoClientRoutes(output, disabledRoutes) {
  const assets = resolve(output, "_astro");
  const scripts = (await readdir(assets)).filter((name) => name.endsWith(".js"));
  for (const script of scripts) {
    const source = await readFile(resolve(assets, script), "utf8");
    for (const route of disabledRoutes) assert.ok(!source.includes(route), `${script} includes disabled runtime route ${route}`);
  }
}

async function browserPage(browser, webOrigin, apiOrigin) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  // Browser evidence uses the real build and local API. External fonts and
  // example media hosts are intentionally outside this test's network.
  const origins = new Set([webOrigin, apiOrigin]);
  await context.route("**/*", (route) => origins.has(new URL(route.request().url()).origin)
    ? route.continue()
    : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return { page, context };
}

function watchApiCalls(page, apiOrigin) {
  const paths = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === apiOrigin) paths.push(url.pathname);
  });
  return paths;
}

test("the same API composes marketing, account and transactional sites", { timeout: 300_000 }, async (t) => {
  const temp = await mkdtemp(resolve(tmpdir(), "three-acts-web-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const web = resolve(temp, "web");
  await cp(process.env.THREE_ACTS_WEB_CHECKOUT ?? defaultWebCheckout, web, {
    recursive: true,
    filter: (source) => {
      const name = basename(source);
      return !ignoredEntries.has(name) && !name.startsWith(".env");
    }
  });
  const releaseInstaller = "scripts/install-platform.mjs";
  if (existsSync(resolve(web, releaseInstaller))) {
    await runCommand(process.execPath, [releaseInstaller], web);
  }
  await runCommand("npm", ["ci", "--no-audit", "--no-fund"], web);
  const accountOutput = resolve(temp, "account");
  const shopOutput = resolve(temp, "storefront");
  const marketingOutput = resolve(temp, "marketing");
  const [accountHost, shopHost, marketingHost] = await Promise.all([
    serveWebsite(accountOutput), serveWebsite(shopOutput), serveWebsite(marketingOutput)
  ]);
  for (const server of [accountHost, shopHost, marketingHost]) t.after(() => server.close());
  const fixture = await startFixture({ allowedOrigins: [accountHost.origin, shopHost.origin, marketingHost.origin] });
  t.after(() => fixture.close());

  let browser;
  if (process.env.THREE_ACTS_BROWSER === "1") {
    const source = process.env.THREE_ACTS_SOURCE_PATH ?? defaultSourceCheckout;
    const sourceRequire = createRequire(resolve(source, "package.json"));
    const { chromium } = sourceRequire("playwright-core");
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? "chrome", headless: true });
    t.after(() => browser.close());
  }

  await t.test("a build-time override that contradicts the API fails the build", async () => {
    await assert.rejects(
      buildWebsite(web, resolve(temp, "mismatched"), marketingSite, fixture.origin, "https://incorrect.example.test", {
        SITE_FEATURES: "auth"
      }),
      /Website capability mismatch/
    );
  });

  await t.test("the account-only build includes account screens and omits commerce and submission islands", async (verify) => {
    await buildWebsite(web, accountOutput, accountSite, fixture.origin, "https://account.example.test");
    assert.equal((await fetch(accountHost.origin + "/sign-up")).status, 200);
    assert.equal((await fetch(accountHost.origin + "/account/password")).status, 200);
    await assertOmittedPages(accountHost.origin, storefrontPages);
    await assertNoClientRoutes(accountOutput, ["/shop/checkout", "/shop/quote", "/forms/submit"]);
    const contact = await (await fetch(accountHost.origin + "/contact")).text();
    assert.doesNotMatch(contact, /<astro-island\b[^>]*component-url="[^"]*(?:contact-form|newsletter-form|inquiry-form)/i);
    assert.match(contact, /mailto:/);

    await verify.test("registration, profile update and sign out work on the built site", {
      skip: !browser && "Set THREE_ACTS_BROWSER=1 to exercise Chrome"
    }, async (browserTest) => {
      const { page, context } = await browserPage(browser, accountHost.origin, fixture.origin);
      browserTest.after(() => context.close());
      const paths = watchApiCalls(page, fixture.origin);
      const email = "browser-account@example.test";
      const password = "browser-fixture-password";

      await page.goto(accountHost.origin + "/sign-up");
      await page.getByRole("textbox", { name: /^Full name/ }).fill("Fixture Account");
      await page.getByRole("textbox", { name: /^Email/ }).fill(email);
      await page.getByLabel(/^Password/).fill(password);
      await page.getByLabel(/^Confirm password/).fill(password);
      await page.getByRole("button", { name: "Create account" }).click();
      await page.waitForURL("**/account");
      const fullName = page.getByRole("textbox", { name: /^Full name/ });
      await fullName.fill("Updated fixture account");
      const [save] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/account" && response.request().method() === "PUT"),
        page.getByRole("button", { name: "Save changes" }).click()
      ]);
      assert.equal(save.status(), 200);
      assert.equal((await save.json()).data.customer.name, "Updated fixture account");
      await page.reload();
      await fullName.waitFor();
      assert.equal(await fullName.inputValue(), "Updated fixture account");
      assert.equal(await page.getByRole("tab", { name: "Orders" }).count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

      await Promise.all([
        page.waitForURL(accountHost.origin + "/", { waitUntil: "commit" }),
        page.getByRole("button", { name: "Sign out" }).click()
      ]);
      await page.goto(accountHost.origin + "/account", { waitUntil: "commit" });
      await page.waitForURL("**/sign-in?next=/account", { waitUntil: "commit" });
      assert.ok(paths.includes("/api/auth/sign-up") && paths.includes("/api/auth/account"));
      assert.ok(paths.every((path) => path.startsWith("/api/auth/")), paths.join(", "));
    });

    await verify.test("the shopper reset link clears the URL, changes the password once and rejects reuse", {
      skip: !browser && "Set THREE_ACTS_BROWSER=1 to exercise Chrome"
    }, async (browserTest) => {
      const { page, context } = await browserPage(browser, accountHost.origin, fixture.origin);
      browserTest.after(() => context.close());
      const url = accountHost.origin + "/account/password";
      const email = "browser-password@example.test";
      const scope = { "X-Workspace": accountSite.workspace, "X-Site": accountSite.site, "Content-Type": "application/json" };
      const auth = (path, password) => fetch(fixture.origin + "/api/auth/" + path, {
        headers: scope, method: "POST", body: JSON.stringify({ name: "Password fixture", email, password })
      });
      const oldSession = await auth("sign-up", "first-fixture-password");
      assert.equal(oldSession.status, 200);
      const token = (await oldSession.json()).data.token;
      const link = await fixture.requestPasswordReset(accountSite, email);
      assert.ok(link.startsWith("/account/password#token="));
      const requests = [];
      page.on("request", (request) => requests.push(request.url(), request.headers().referer ?? ""));
      const capture = async (state) => {
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        if (process.env.THREE_ACTS_BROWSER_OUT) {
          await page.screenshot({ path: resolve(process.env.THREE_ACTS_BROWSER_OUT, "password-" + state + ".png") });
        }
      };

      await page.goto(url);
      await page.getByRole("alert").filter({ hasText: "complete link" }).waitFor();
      await capture("missing");
      await page.goto("about:blank");
      await page.goto(accountHost.origin + link);
      const password = "new-browser-test-password";
      const first = page.getByLabel(/^New password/);
      const repeat = page.getByLabel(/^Confirm password/);
      const submit = page.getByRole("button", { name: "Save password" });
      await first.waitFor();
      assert.equal(page.url(), url);
      assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "no-referrer");
      assert.match(await page.locator('meta[name="robots"]').getAttribute("content"), /noindex/);
      await capture("mobile");
      await first.fill(password);
      await repeat.fill("incorrect-password");
      await submit.click();
      await page.getByRole("alert").filter({ hasText: "must match" }).waitFor();
      assert.ok(!requests.some((value) => value.endsWith("/auth/password-reset")));
      await capture("mismatch");
      await page.setViewportSize({ width: 1280, height: 800 });
      await repeat.fill(password);
      await capture("desktop");
      await submit.click();
      await page.getByRole("status").filter({ hasText: "password is saved" }).waitFor();
      await capture("saved");
      const session = await fetch(fixture.origin + "/api/auth/session", { headers: { ...scope, Authorization: "Bearer " + token } });
      assert.equal((await session.json()).data.user, null);
      assert.equal((await auth("sign-in", password)).status, 200);
      assert.equal((await auth("sign-in", "first-fixture-password")).status, 401);
      await page.goto("about:blank");
      await page.goto(accountHost.origin + link);
      await first.fill("another-test-password");
      await repeat.fill("another-test-password");
      await submit.click();
      await page.getByRole("alert").filter({ hasText: "expired" }).waitFor();
      await capture("expired");
      assert.ok(!requests.some((value) => value.includes("token=")), "the token must never appear in URLs or referrers sent over HTTP");
      assert.equal((await auth("sign-in", password)).status, 200);
    });
  });

  await t.test("the transactional build renders published products and checks out using the shared API", async (verify) => {
    const product = { slug: "browser-fixture-product", title: "Browser fixture product", price: 25, inventory: 10 };
    await fixture.seedProduct(shopSite, product);
    await buildWebsite(web, shopOutput, shopSite, fixture.origin, "https://storefront.example.test");
    const productPage = await fetch(shopHost.origin + "/shop/" + product.slug);
    assert.equal(productPage.status, 200);
    const html = await productPage.text();
    assert.ok(html.includes(product.title));

    await verify.test("the storefront fits preview widths and Shop remains reachable on a short screen", {
      skip: !browser && "Set THREE_ACTS_BROWSER=1 to exercise Chrome"
    }, async (browserTest) => {
      const { page, context } = await browserPage(browser, shopHost.origin, fixture.origin);
      browserTest.after(() => context.close());
      await page.goto(shopHost.origin + "/about");
      const header = page.locator("header");
      for (const [width, height] of [[1024, 720], [768, 700], [768, 1024], [390, 844], [598, 340]]) {
        await page.setViewportSize({ width, height });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `The storefront overflows at ${width}×${height}`);
        const menu = header.locator("summary");
        if (await menu.isVisible()) {
          await menu.press("Enter");
          await header.getByRole("navigation", { name: "Mobile" }).waitFor();
        }
        const shop = header.getByRole("link", { name: "Shop", exact: true });
        await shop.focus();
        await shop.scrollIntoViewIfNeeded();
        const box = await shop.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width &&
          box.y >= 0 && box.y + box.height <= height, `Shop is clipped at ${width}×${height}`);
        if (height === 340) {
          await shop.press("Enter");
          await page.waitForURL("**/shop");
        } else if (await menu.isVisible()) {
          await menu.press("Enter");
        }
      }
    });

    await verify.test("a guest places a mock-paid order using the built checkout", {
      skip: !browser && "Set THREE_ACTS_BROWSER=1 to exercise Chrome"
    }, async (browserTest) => {
      const { page, context } = await browserPage(browser, shopHost.origin, fixture.origin);
      browserTest.after(() => context.close());
      const paths = watchApiCalls(page, fixture.origin);
      await page.goto(shopHost.origin + "/shop/" + product.slug);
      // A client:load island can render before React handles input.
      await page.locator("astro-island").filter({ has: page.getByRole("button", { name: "Add to cart" }) })
        .locator("xpath=self::*[not(@ssr)]").waitFor({ state: "attached" });
      await page.getByRole("button", { name: "Add to cart" }).click();
      // Wait for the live stock check and durable cart write before leaving the product.
      await page.getByRole("link", { name: "View cart", exact: true }).click();
      await page.getByRole("link", { name: "Proceed to checkout", exact: true }).click();

      await page.getByRole("textbox", { name: /^Full name/ }).fill("Fixture Shopper");
      await page.getByRole("textbox", { name: "Email", exact: true }).fill("browser-guest@example.test");
      await page.getByRole("textbox", { name: /^Billing name/ }).fill("Fixture Shopper");
      await page.getByRole("textbox", { name: /^Address/ }).fill("1 Fixture Road");
      await page.getByRole("textbox", { name: /^City/ }).fill("Fixture City");
      await page.getByRole("textbox", { name: /^Postal code/ }).fill("90210");
      await page.getByRole("combobox", { name: /^Country/ }).selectOption("US");
      await page.getByRole("radio", { name: /^Card/ }).check();
      const [checkout] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === "/api/shop/checkout" && response.request().method() === "POST"),
        page.getByRole("button", { name: "Place order" }).click()
      ]);
      assert.equal(checkout.status(), 201);
      await page.waitForURL(/\/checkout\/complete\?order=[^&]+/, { waitUntil: "commit" });
      const orderNumber = new URL(page.url()).searchParams.get("order");
      await page.getByRole("heading", { name: `Order ${orderNumber} confirmed` }).waitFor();
      assert.equal(await page.getByText("1 Fixture Road").count(), 0, "the guest receipt must not render a private address");
      assert.ok(paths.includes("/api/shop/quote") && paths.includes("/api/shop/checkout"));
      assert.ok(!paths.some((path) => path.startsWith("/api/content/")), paths.join(", "));
      const scope = { "X-Workspace": shopSite.workspace, "X-Site": shopSite.site };
      const orders = await fetch(fixture.origin + "/api/cms/collections/orders/records", {
        headers: { ...scope, Authorization: "Bearer " + await fixture.getEditorToken() }
      });
      assert.equal(orders.status, 200);
      const stored = (await orders.json()).data.records.find(({ values }) => values.orderNumber === orderNumber);
      assert.equal(stored.values.paymentStatus, "paid");
      assert.equal(stored.values.total, product.price);
      const inventory = await fetch(fixture.origin + "/api/shop/products/" + product.slug, { headers: scope });
      assert.equal((await inventory.json()).data.product.inventory, product.inventory - 1);
    });
  });

  await t.test("a custom widget shares the Web session and discovers features through the real same-origin Astro proxy", {
    skip: !browser && "Set THREE_ACTS_BROWSER=1 to exercise Chrome"
  }, async (verify) => {
    // This page only exists inside the disposable consumer. Exercise a fresh
    // SDK client with the quickstart defaults alongside Web's own auth client.
    const probe = resolve(web, "src/pages/session-probe.astro");
    await writeFile(probe, `<output></output><script>
      import { createWebsiteClient } from "@three-acts/sdk";
      import { authClient } from "../lib/session";
      const client = createWebsiteClient({ workspace: import.meta.env.PUBLIC_WORKSPACE, site: import.meta.env.PUBLIC_SITE });
      const result = document.querySelector("output");
      const profile = await client.site.features();
      await authClient.signUp({ name: "Custom profile", email: "custom-widget@example.test", password: "fixture-widget-password" });
      const email = client.auth.getUser()?.email;
      const account = await client.account.get();
      await client.auth.signOut();
      result.textContent = JSON.stringify({ features: profile.features, email, stored: account.customer.email, signedOut: authClient.getUser() === null });
    </script>`);
    verify.after(() => rm(probe, { force: true }));
    const env = {
      ...process.env, API_ORIGIN: fixture.origin, CONTENT_SOURCE: "api", PUBLIC_API_URL: "",
      PUBLIC_SITE: accountSite.site, PUBLIC_WORKSPACE: accountSite.workspace,
      PUBLIC_MEDIA_ORIGIN: "https://media.example.test", VITE_SITE_URL: "https://account.example.test",
      ASTRO_TELEMETRY_DISABLED: "1"
    };
    delete env.SITE_PRESET;
    delete env.SITE_FEATURES;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { dev } from "astro";
      const server = await dev({ server: { host: "127.0.0.1", port: 0 }, devToolbar: { enabled: false } });
      process.send(server.address.port);
    `], { cwd: web, env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    verify.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill();
        return closed;
      }
    });
    const [port] = await once(child, "message", { signal: AbortSignal.timeout(25_000) });
    const local = "http://127.0.0.1:" + port;
    const { page, context } = await browserPage(browser, local, local);
    verify.after(() => context.close());
    const paths = watchApiCalls(page, local);
    await page.goto(local + "/session-probe");
    const output = page.locator("output");
    await output.waitFor();
    assert.deepEqual(JSON.parse(await output.textContent()), {
      features: ["auth"], email: "custom-widget@example.test", stored: "custom-widget@example.test", signedOut: true
    });
    assert.ok(paths.includes("/api/site/features") && paths.includes("/api/auth/account"));
  });

  await t.test("marketing serves only its own published HTML after the API stops", async (verify) => {
    const builtOrigin = "https://marketing.example.test";
    await fixture.seedArticle(marketingSite, marketingArticle);
    const mainTitle = "Marketing copy owned by the main site";
    await fixture.seedArticle(shopSite, { ...marketingArticle, title: mainTitle });
    await buildWebsite(web, marketingOutput, marketingSite, fixture.origin, builtOrigin);

    await fixture.stopApi();
    await assert.rejects(fetch(fixture.origin + "/api/platform-health", { signal: AbortSignal.timeout(3_000) }));

    const home = await fetch(marketingHost.origin);
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.match(homeHtml, /<main\b/);
    assert.doesNotMatch(homeHtml, /<astro-island\b[^>]*component-url="[^"]*(?:cart-button|account-link)/i);
    await assertNoClientRoutes(marketingOutput, ["/auth/password-reset", "/auth/sign-in", "/auth/sign-up", "/auth/account", "/shop/checkout", "/shop/quote"]);

    const articlePath = "/blog/" + marketingArticle.slug;
    const article = await fetch(marketingHost.origin + articlePath);
    assert.equal(article.status, 200);
    const html = await article.text();
    assert.ok(html.includes(marketingArticle.title), "built article includes the selected site's published title");
    assert.ok(html.includes(marketingArticle.body), "built article includes editorial text without runtime API access");
    assert.ok(!html.includes(mainTitle), "the main site's record with the same slug did not reach the secondary site");
    assert.ok(html.includes(builtOrigin + articlePath), "article includes the configured canonical origin");

    const sitemap = await readFile(resolve(marketingOutput, "sitemap.xml"), "utf8");
    assert.ok(sitemap.includes(builtOrigin + articlePath));
    const disabledPages = [...storefrontPages, ...accountPages];
    for (const path of disabledPages) assert.ok(!sitemap.includes(builtOrigin + path), path);
    await assertOmittedPages(marketingHost.origin, disabledPages);

    await verify.test("Chrome renders published marketing content with no API or disabled script requests", {
      skip: !browser && "Set THREE_ACTS_BROWSER=1 to exercise Chrome"
    }, async (browserTest) => {
      const { page, context } = await browserPage(browser, marketingHost.origin, fixture.origin);
      browserTest.after(() => context.close());
      const scripts = [];
      const paths = watchApiCalls(page, fixture.origin);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (request.resourceType() === "script" && url.origin === marketingHost.origin) scripts.push(url.pathname);
      });
      await page.goto(marketingHost.origin + articlePath);
      await page.getByRole("heading", { name: marketingArticle.title }).waitFor();
      await page.getByText(marketingArticle.body, { exact: true }).first().waitFor();
      await page.locator("footer").scrollIntoViewIfNeeded();
      await page.locator('astro-island[component-url*="newsletter-form"]:not([ssr])').waitFor({ state: "attached" });
      assert.ok(scripts.some((path) => /newsletter-form/i.test(path)), scripts.join(", "));
      assert.ok(scripts.every((path) => !/(?:account-link|cart-button|checkout|sign-in|sign-up)/i.test(path)), scripts.join(", "));
      assert.deepEqual(paths, []);
    });
  });
});
