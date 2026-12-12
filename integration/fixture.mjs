import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const apiRoot = fileURLToPath(new URL("../", import.meta.url));
const loopback = "127.0.0.1";
const adminEmail = "editor@example.test";
const alphaEmail = "alpha-editor@example.test";
const password = "fixture-editor-password";
const siteMediaPrefix = ({ workspace, site }) => site === "main" ? workspace : workspace + "/sites/" + site;

export const shopSite = { workspace: "fixture-alpha", site: "main" };
export const marketingSite = { workspace: shopSite.workspace, site: "launch" };
export const accountSite = { workspace: shopSite.workspace, site: "account" };
export const otherSite = { workspace: "fixture-beta", site: "main" };

export const marketingArticle = {
  slug: "shared-platform-live-marketing",
  title: "Shared platform live marketing",
  body: "Published copy from the shared API."
};

export const tourForm = {
  id: "custom-tour",
  label: "Tour request",
  fields: [
    { key: "groupSize", type: "text", label: "Group size", required: true },
    { key: "time", type: "select", label: "Time", options: [{ value: "am", label: "Morning" }] }
  ]
};
export const fixtureMediaHost = "00000000000000000000000000000000.r2.cloudflarestorage.com";

const workspaces = [
  {
    slug: shopSite.workspace,
    name: "Fixture Alpha",
    members: [adminEmail, alphaEmail],
    sites: [
      { slug: shopSite.site, name: "Main shop" },
      { slug: marketingSite.site, name: "Marketing launch" },
      { slug: accountSite.site, name: "Account portal" }
    ]
  },
  { slug: otherSite.workspace, name: "Fixture Beta", members: [adminEmail] }
];

async function startDeployProvider() {
  const sites = {
    main: { projectId: "prj_main", jobId: "job_main", baseline: "dpl_OldMain", ready: "dpl_main" },
    launch: { projectId: "prj_launch", jobId: "job_launch", baseline: "dpl_OldLaunch", ready: "dpl_launch" }
  };
  const calls = [];
  const current = new Map();
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const reply = (status, payload) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(payload));
    };

    if (request.method === "POST" && url.pathname.startsWith("/hooks/")) {
      const site = url.pathname.slice("/hooks/".length);
      const config = Object.hasOwn(sites, site) ? sites[site] : undefined;
      if (!config || request.headers.authorization) return reply(404, {});
      calls.push(site);
      current.set(config.projectId, {
        uid: config.ready,
        projectId: config.projectId,
        readyState: "READY",
        url: site + ".example.test",
        createdAt: Date.now()
      });
      return reply(200, { job: { id: config.jobId } });
    }

    if (request.headers.authorization !== "Bearer fixture-deploy-token") return reply(401, {});
    if (request.method === "GET" && url.pathname === "/v6/deployments") {
      const projectId = url.searchParams.get("projectId");
      const config = Object.values(sites).find((candidate) => candidate.projectId === projectId);
      if (!config) return reply(404, {});
      return reply(200, {
        deployments: [current.get(projectId) ?? { uid: config.baseline, projectId, readyState: "READY" }]
      });
    }

    if (request.method === "GET" && url.pathname.startsWith("/v13/deployments/")) {
      const deploymentId = url.pathname.slice("/v13/deployments/".length);
      const config = Object.values(sites).find((candidate) => [candidate.ready, candidate.baseline].includes(deploymentId));
      return config ? reply(200, { projectId: config.projectId, readyState: "READY" }) : reply(404, {});
    }

    reply(404, {});
  });
  server.listen(0, loopback);
  await once(server, "listening");
  return {
    origin: "http://" + loopback + ":" + server.address().port,
    calls,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  };
}

export function jsonPost(data) {
  return { method: "POST", body: JSON.stringify(data) };
}

async function startApi(env) {
  // Running Node directly keeps the child handle on the API process. An npm
  // or tsx launcher could survive cleanup with its own unrelated child PID.
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/dev-server.ts"], {
    cwd: apiRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let logs = "";
  let stopping;
  const stop = () => {
    if (stopping) return stopping;
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    stopping = new Promise((resolve) => {
      const deadline = setTimeout(() => child.kill("SIGKILL"), 2_000);
      child.once("close", () => {
        clearTimeout(deadline);
        resolve();
      });
      child.kill();
    });
    return stopping;
  };
  const appendLog = (part) => {
    logs = (logs + part).slice(-16_000);
      if (process.env.THREE_ACTS_DEBUG_API === "1") process.stderr.write(part);
  };
  child.stdout.on("data", appendLog);
  child.stderr.on("data", appendLog);
  try {
    const port = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => abort(new Error("Timed out starting the fixture API")), 15_000);
      function cleanup() {
        clearTimeout(deadline);
        child.stdout.off("data", ready);
        child.off("error", abort);
        child.off("exit", exited);
      }
      function abort(error) {
        cleanup();
        reject(error);
      }
      function exited(code, signal) {
        abort(new Error("Fixture API exited before startup (" + (code ?? signal) + ")"));
      }
      function ready() {
        const match = /API dev server listening on http:\/\/localhost:([1-9]\d*)/.exec(logs);
        if (match) {
          cleanup();
          resolve(Number(match[1]));
        }
      }
      child.stdout.on("data", ready);
      child.once("error", abort);
      child.once("exit", exited);
    });
    const origin = "http://" + loopback + ":" + port;
    const health = await fetch(origin + "/api/platform-health", { signal: AbortSignal.timeout(5_000) });
    if (!health.ok || (await health.json()).ok !== true) throw new Error("Fixture API health check failed");
    return {
      origin,
      stop,
      async resetLink(email) {
        // Local development delivery writes the link to the fixture process's
        // log, separately from the operator-facing response.
        const marker = "[people] password-reset link for " + email + ": ";
        for (let i = 0; i < 40; i++) {
          const line = logs.split("\n").findLast((value) => value.startsWith(marker));
          if (line?.includes("#token=")) return line.slice(marker.length).trim();
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error("The fixture did not deliver an account link.");
      }
    };
  } catch (error) {
    await stop();
    throw new Error(`${error.message}\n${logs}`, { cause: error });
  }
}

export async function startFixture({ allowedOrigins = [] } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "three-acts-integration-"));
  let provider;
  let api;
  let closing;
  const close = () => {
    closing ??= (async () => {
      try {
        await api?.stop();
      } finally {
        try {
          await provider?.close();
        } finally {
          await rm(dataDir, { recursive: true, force: true });
        }
      }
    })();
    return closing;
  };

  try {
    provider = await startDeployProvider();
    api = await startApi({
      PATH: process.env.PATH,
      NODE_ENV: "test",
      HOST: loopback,
      PORT: "0",
      THREE_ACTS_SKIP_LOCAL_ENV: "1",
      AGENCY_STORE: "file",
      CMS_WORKSPACES: JSON.stringify(workspaces),
      CMS_DATA_BACKEND: "file",
      CMS_DATA_DIR: dataDir,
      R2_ACCOUNT_ID: fixtureMediaHost.split(".")[0],
      R2_ACCESS_KEY_ID: "fixture-public-access-id",
      R2_SECRET_ACCESS_KEY: "fixture-private-access-key",
      R2_BUCKET: "fixture-bucket",
      R2_PUBLIC_ORIGIN: "https://media.example.test",
      CMS_AUTH_MODE: "env",
      CMS_OWNER_EMAIL: adminEmail,
      CMS_EDITORS: `${adminEmail}:${password},${alphaEmail}:${password}`,
      AUTH_SECRET: randomBytes(32).toString("hex"),
      SHOP_OPEN_PASSWORDS: "false",
      PAYMENT_PROVIDER: "mock",
      API_ALLOWED_ORIGINS: allowedOrigins.join(","),
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_PLATFORM_FEATURES: "forms",
      WORKSPACE_FIXTURE_ALPHA__SITE_ACCOUNT_PLATFORM_FEATURES: "auth",
      WORKSPACE_FIXTURE_ALPHA__SITE_PORTAL_PLATFORM_FEATURES: "auth,order-history",
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_PLATFORM_FORMS: JSON.stringify([tourForm]),
      WORKSPACE_FIXTURE_BETA_PLATFORM_FORMS: JSON.stringify([{ ...tourForm, label: "Beta tour request" }]),
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([
        {
          id: "custom-courses",
          label: "Courses",
          fields: [{ key: "summary", label: "Summary", type: "textarea", required: true }]
        },
        {
          id: "custom-lessons",
          label: "Lessons",
          fields: [
            { key: "course", label: "Course", type: "reference", collectionId: "custom-courses", required: true },
            { key: "relatedCourses", label: "Related courses", type: "reference", collectionId: "custom-courses", cardinality: "multiple" }
          ]
        }
      ]),
      WORKSPACE_FIXTURE_ALPHA__PROJECT_COMMERCE_SERVICES_SHARED_CONTENT: JSON.stringify({
        sourceSite: "catalogue",
        collections: ["articles"]
      }),
      WORKSPACE_FIXTURE_ALPHA__PROJECT_COMMERCE_SERVICES_SHARED_SHOP: JSON.stringify({
        sourceSite: "catalogue",
        memberSites: ["portal"],
        sessionVersion: "fixture-version-one"
      }),
      WORKSPACE_FIXTURE_ALPHA_VERCEL_API_BASE: provider.origin,
      WORKSPACE_FIXTURE_ALPHA_VERCEL_DEPLOY_HOOK_URL: provider.origin + "/hooks/main",
      WORKSPACE_FIXTURE_ALPHA_VERCEL_PROJECT_ID: "prj_main",
      WORKSPACE_FIXTURE_ALPHA_VERCEL_TOKEN: "fixture-deploy-token",
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_VERCEL_API_BASE: provider.origin,
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_VERCEL_DEPLOY_HOOK_URL: provider.origin + "/hooks/launch",
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_VERCEL_PROJECT_ID: "prj_launch",
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_VERCEL_TOKEN: "fixture-deploy-token"
    });

    const baseUrl = api.origin + "/api";
    const scopedFetch = (site, token) => async (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Accept", "application/json");
      if (init?.body) headers.set("Content-Type", "application/json");
      if (site) {
        headers.set("X-Workspace", site.workspace);
        headers.set("X-Site", site.site);
      }
      if (token) headers.set("Authorization", "Bearer " + token);
      const response = await fetch(baseUrl + path, { ...init, headers, signal: AbortSignal.timeout(5_000) });
      const envelope = await response.json();
      if (!response.ok || !envelope.ok) {
        throw new Error(`Fixture setup request ${path} returned ${response.status} ${envelope.error?.code}: ${envelope.error?.message}`);
      }
      return envelope.data;
    };
    const getToken = async (email = adminEmail) => {
      const session = await scopedFetch()("/auth/sign-in", jsonPost({ scope: "cms", email, password }));
      return session.token;
    };

    const publishWith = (request) => async (collection, values) => {
      const root = `/cms/collections/${collection}`;
      const record = await request(`${root}/records`, jsonPost({ values }));
      await request(`${root}/status`, jsonPost({ recordIds: [record.id], publishStatus: "queued_to_publish" }));
      await request("/cms/publish", jsonPost({ collectionId: collection }));
      return record;
    };

    return {
      origin: api.origin,
      deployHooks: provider.calls,
      stopApi: api.stop,
      close,
      getEditorToken: () => getToken(),
      async requestPasswordReset(site, email) {
        const request = scopedFetch(site, await getToken());
        const people = await request("/cms/people");
        const person = people.find((entry) => entry.email === email);
        if (!person) throw new Error("The fixture account was not registered.");
        const response = await request("/cms/people/" + person.id + "/password-reset", jsonPost({}));
        if (response.delivery !== "none" || JSON.stringify(response).includes("#token=")) {
          throw new Error("Unexpected hosted mail delivery or operator link exposure.");
        }
        return api.resetLink(email);
      },
      getAlphaEditorToken: () => getToken(alphaEmail),
      async seedArticle(site, article) {
        const create = publishWith(scopedFetch(site, await getToken()));
        const authorSlug = article.slug + "-author";
        await create("authors", {
          name: article.title + " Author",
          slug: authorSlug,
          bio: "Local integration fixture."
        });
        await create("articles", {
          ...article,
          excerpt: article.body,
          author: authorSlug,
          coverImage: `https://media.example.test/${siteMediaPrefix(site)}/cover.webp`,
          publishedAt: "2026-12-01T08:00:00.000Z"
        });
      },
      async seedProduct(site, { slug, title, price, inventory }) {
        const create = publishWith(scopedFetch(site, await getToken()));
        const category = slug + "-category";
        await create("product-categories", { name: "Test catalogue", slug: category });
        const product = await create("products", {
          slug,
          title,
          sku: slug,
          category,
          price,
          currency: "USD",
          inventory,
          availability: "in_stock",
          shortDescription: "Published product used to verify a built Astro storefront.",
          images: JSON.stringify([{ src: `https://media.example.test/${siteMediaPrefix(site)}/product.webp` }])
        });
        return product.id;
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}
