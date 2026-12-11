import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const platform = fileURLToPath(new URL("../", import.meta.url));
const loopback = "127.0.0.1";
const adminEmail = "editor@example.test";
const alphaEmail = "alpha-editor@example.test";
const password = "fixture-editor-password";

export const shopSite = { workspace: "fixture-alpha", site: "main" };
export const marketingSite = { workspace: shopSite.workspace, site: "launch" };
export const otherSite = { workspace: "fixture-beta", site: "main" };

export const marketingArticle = {
  slug: "shared-platform-live-marketing",
  title: "Shared platform live marketing",
  body: "Published copy from the shared API."
};

const workspaces = [
  {
    slug: shopSite.workspace,
    name: "Fixture Alpha",
    members: [adminEmail, alphaEmail],
    sites: [{ slug: shopSite.site, name: "Main shop" }, { slug: marketingSite.site, name: "Marketing launch" }]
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
  const child = spawn(process.execPath, ["--import", "tsx", "apps/api/scripts/dev-server.ts"], {
    cwd: platform,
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
    const health = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(5_000) });
    if (!health.ok || (await health.json()).ok !== true) throw new Error("Fixture API health check failed");
    return { origin, stop };
  } catch (error) {
    await stop();
    throw new Error(`${error.message}\n${logs}`, { cause: error });
  }
}

export async function startFixture() {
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
      CMS_AUTH_MODE: "env",
      CMS_OWNER_EMAIL: adminEmail,
      CMS_EDITORS: `${adminEmail}:${password},${alphaEmail}:${password}`,
      AUTH_SECRET: randomBytes(32).toString("hex"),
      SHOP_OPEN_PASSWORDS: "false",
      PAYMENT_PROVIDER: "mock",
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_PLATFORM_FEATURES: "forms",
      WORKSPACE_FIXTURE_ALPHA__SITE_LAUNCH_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([{
        id: "custom-courses",
        label: "Courses",
        fields: [{ key: "summary", label: "Summary", type: "textarea", required: true }]
      }]),
      WORKSPACE_FIXTURE_ALPHA__PROJECT_COMMERCE_SERVICES_SHARED_CONTENT: JSON.stringify({
        sourceSite: "catalogue",
        collections: ["articles"]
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

    return {
      origin: api.origin,
      deployHooks: provider.calls,
      stopApi: api.stop,
      close,
      getEditorToken: () => getToken(),
      getAlphaEditorToken: () => getToken(alphaEmail),
      async seedArticle(site, article) {
        const request = scopedFetch(site, await getToken());
        async function create(collection, values) {
          const root = `/cms/collections/${collection}`;
          const record = await request(`${root}/records`, jsonPost({ values }));
          await request(`${root}/status`, jsonPost({ recordIds: [record.id], publishStatus: "queued_to_publish" }));
          await request("/cms/publish", jsonPost({ collectionId: collection }));
        }
        const authorSlug = article.slug + "-author";
        await create("authors", {
          name: article.title + " Author",
          slug: authorSlug,
          bio: "Local integration fixture."
        });
        const mediaPrefix = site.site === "main" ? site.workspace : site.workspace + "/sites/" + site.site;
        await create("articles", {
          ...article,
          excerpt: article.body,
          author: authorSlug,
          coverImage: `https://media.example.test/${mediaPrefix}/cover.webp`,
          publishedAt: "2026-12-01T08:00:00.000Z"
        });
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}
