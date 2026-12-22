import { deployGit } from "./agency/providers.js";
/**
 * Vercel integration helpers for the CMS "Publish" flow.
 *
 * - `triggerDeploy` fires a Deploy Hook (rebuilds the static web app so it picks
 *   up newly published content), and records a baseline: the production
 *   deployment that was live right before the hook fired, plus the trigger
 *   timestamp. The CMS uses those to poll for "the deployment we just
 *   started" specifically via `getDeploymentStatus({ after, since })`.
 * - `getDeploymentStatus` polls the Vercel REST API for live deployment state so
 *   the CMS can show real progress (queued → building → ready/error).
 *
 * All secrets stay server-side (this app), never in the browser. When the env
 * is not configured, helpers return an `unconfigured` state so local dev and
 * un-provisioned previews degrade gracefully instead of erroring.
 */

import type { ProjectGit } from "./publishing/git.js";
import type { PublishTarget } from "../domains/cms-schema/index.js";
import { ApiError } from "./http.js";
import { managedHosting, workspaceEnv, workspacesEnabled } from "./workspaces.js";

export type DeploymentState =
  | "QUEUED"
  | "INITIALIZING"
  | "BUILDING"
  | "READY"
  | "ERROR"
  | "CANCELED"
  | "pending"
  | "unconfigured"
  | "unknown";

export type DeployTriggerResult = {
  triggered: boolean;
  state: DeploymentState;
  deploymentId?: string;
  jobId?: string;
  baselineDeploymentId?: string;
  triggeredAt: string;
  message?: string;
};

export type DeploymentStatusOptions = {
  target?: PublishTarget;
  id?: string;
  after?: string;
  since?: string;
};

export type DeploymentStatus = {
  state: DeploymentState;
  id?: string;
  url?: string;
  readyAt?: string;
  createdAt?: string;
  message?: string;
};

const DEPLOYMENT_ID_PATTERN = /^dpl_[A-Za-z0-9]+$/;

// Override for self-hosted proxies or local testing; defaults to Vercel.
const apiBase = () => (workspaceEnv("VERCEL_API_BASE") ?? "https://api.vercel.com").replace(/\/+$/, "");

/** Build a Vercel API URL, encoding every query value and appending the team id when configured. */
function buildUrl(path: string, params: Record<string, string | undefined>) {
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      query.set(key, value);
    }
  }

  const teamId = workspaceEnv("VERCEL_TEAM_ID");
  if (teamId) {
    query.set("teamId", teamId);
  }

  const queryString = query.toString();
  return `${apiBase()}${path}${queryString ? `?${queryString}` : ""}`;
}

function authHeaders() {
  return { Authorization: `Bearer ${workspaceEnv("VERCEL_TOKEN")}` };
}

/** The site's Vercel project, or null until both its token and project id are set. */
export function projectIdFor(target: PublishTarget = "production") {
  return workspaceEnv(target === "staging" ? "VERCEL_STAGING_PROJECT_ID" : "VERCEL_PROJECT_ID");
}

export function hookFor(target: PublishTarget = "production") {
  return workspaceEnv(target === "staging" ? "VERCEL_STAGING_DEPLOY_HOOK_URL" : "VERCEL_DEPLOY_HOOK_URL");
}

export function vercelProject(target?: PublishTarget): { projectId: string } | null {
  const projectId = projectIdFor(target);
  return workspaceEnv("VERCEL_TOKEN") && projectId ? { projectId } : null;
}

/** Whether publishing can start a rebuild (a deploy hook is set). */
export const deployHookConfigured = () => Boolean((managedHosting()?.state === "ready" && vercelProject()) || workspaceEnv("VERCEL_DEPLOY_HOOK_URL"));

export type VercelFailure = { status: number; code?: string; message?: string };

/**
 * A Vercel REST call with the site's token and team. Resolves the parsed JSON;
 * rejects with a `VercelFailure` (status plus Vercel's own code and message)
 * so callers can say what went wrong in their own words.
 */
export async function vercelRequest<T>(path: string, init: { method?: string; params?: Record<string, string | undefined>; body?: unknown } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(buildUrl(path, init.params ?? {}), {
      method: init.method ?? "GET", redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { ...authHeaders(), ...(init.body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body)
    });
  } catch {
    throw { status: 0, message: "Vercel couldn't be reached." } satisfies VercelFailure;
  }
  const payload = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  if (!response.ok) throw { status: response.status, code: payload.error?.code, message: payload.error?.message } satisfies VercelFailure;
  return payload as T;
}

/** Normalize the several state field names Vercel uses across endpoints. */
function normalizeState(raw: unknown): DeploymentState {
  const value = typeof raw === "string" ? raw.toUpperCase() : "";
  switch (value) {
    case "QUEUED":
    case "INITIALIZING":
    case "BUILDING":
    case "READY":
    case "ERROR":
    case "CANCELED":
      return value;
    case "PENDING":
      return "pending";
    default:
      return "unknown";
  }
}

type RawDeployment = {
  uid?: string;
  state?: string;
  readyState?: string;
  url?: string;
  ready?: number;
  createdAt?: number;
};

function toDeploymentStatus(deployment: RawDeployment): DeploymentStatus {
  return {
    state: normalizeState(deployment.readyState ?? deployment.state),
    id: deployment.uid,
    url: deployment.url ? `https://${deployment.url}` : undefined,
    readyAt: deployment.ready ? new Date(deployment.ready).toISOString() : undefined,
    createdAt: deployment.createdAt ? new Date(deployment.createdAt).toISOString() : undefined
  };
}

/** Best-effort lookup of the current production deployment, used as a trigger baseline. Never throws. */
async function fetchLatestProductionDeploymentId(projectId: string): Promise<string | undefined> {
  try {
    const url = buildUrl("/v6/deployments", { projectId, target: "production", limit: "1" });
    const response = await fetch(url, { headers: authHeaders(), signal: AbortSignal.timeout(4000) });
    if (!response.ok) {
      return undefined;
    }
    const payload = (await response.json()) as { deployments?: RawDeployment[] };
    return payload.deployments?.[0]?.uid;
  } catch {
    return undefined;
  }
}

/** A deploy hook is pinned to its original ref. Deploy the actual project branch instead. */
export async function triggerDeploy(target?: PublishTarget, git?: ProjectGit | null, revision?: string): Promise<DeployTriggerResult> {
  const triggeredAt = new Date().toISOString();
  const host = managedHosting();
  if (host) {
    if (host.state !== "ready" || !target) throw new ApiError(409, "destination_unavailable", "Check the managed website connection.");
    // Managed builds recheck the pinned repository and include the reviewed staging revision.
    const deploymentId = await deployGit(host, target === "staging", revision);
    return { triggered: true, state: "pending", deploymentId, jobId: deploymentId, triggeredAt };
  }
  if (git) {
    const project = vercelProject(target);
    if (!project) throw new ApiError(409, "destination_unavailable", "Check the Vercel connection.");
    const [org, repo] = git.repository.split("/");
    const deployment = await vercelRequest<{ id?: string }>("/v13/deployments", {
      method: "POST", params: { forceNew: "1" },
      body: {
        project: project.projectId, name: git.name, target: "production",
        gitSource: { type: "github", ref: git.branch, ...(git.repoId ? { repoId: git.repoId } : { org, repo }) }
      }
    }).catch(() => null);
    if (!deployment?.id || !DEPLOYMENT_ID_PATTERN.test(deployment.id)) {
      throw new ApiError(502, "deploy_unconfirmed", "Check Vercel before retrying. The build may have started.");
    }
    return { triggered: true, deploymentId: deployment.id, state: "pending", triggeredAt };
  }
  const hookUrl = hookFor(target);
  if (!hookUrl) {
    return {
      triggered: false,
      state: "unconfigured",
      triggeredAt,
      message: "Set VERCEL_DEPLOY_HOOK_URL to enable publishing."
    };
  }

  const token = workspaceEnv("VERCEL_TOKEN");
  const projectId = projectIdFor(target);
  const baselineDeploymentId =
    token && projectId ? await fetchLatestProductionDeploymentId(projectId) : undefined;

  const response = await fetch(hookUrl, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    throw new ApiError(502, "deploy_hook_failed", "Deploy hook failed. Try again shortly.");
  }

  const payload = (await response.json().catch(() => ({}))) as { job?: { id?: string } };

  return {
    triggered: true,
    state: "pending",
    jobId: payload.job?.id,
    baselineDeploymentId,
    triggeredAt
  };
}

async function fetchDeploymentById(id: string, projectId: string | undefined, target?: PublishTarget): Promise<DeploymentStatus> {
  const url = buildUrl(`/v13/deployments/${encodeURIComponent(id)}`, {});
  const response = await fetch(url, { headers: authHeaders() });
  if (!response.ok) {
    throw new ApiError(502, "vercel_lookup_failed", "Vercel deployment lookup failed.");
  }

  const deployment = (await response.json()) as {
    projectId?: string;
    readyState?: string;
    status?: string;
    url?: string;
    ready?: number;
    createdAt?: number;
  };

  if ((workspacesEnabled() || target !== undefined) && deployment.projectId !== projectId) {
    throw new ApiError(404, "not_found", "Deployment not found for this site.");
  }

  return {
    state: normalizeState(deployment.readyState ?? deployment.status),
    id,
    url: deployment.url ? `https://${deployment.url}` : undefined,
    readyAt: deployment.ready ? new Date(deployment.ready).toISOString() : undefined,
    createdAt: deployment.createdAt ? new Date(deployment.createdAt).toISOString() : undefined
  };
}

/** Newest deployment that isn't `after`, and (if `since` given) was created at/after it. */
async function fetchDeploymentAfter(
  projectId: string,
  after: string | undefined,
  since: string | undefined
): Promise<DeploymentStatus> {
  const url = buildUrl("/v6/deployments", { projectId, target: "production", limit: "10" });
  const response = await fetch(url, { headers: authHeaders() });
  if (!response.ok) {
    throw new ApiError(502, "vercel_lookup_failed", "Vercel deployments query failed.");
  }

  const payload = (await response.json()) as { deployments?: RawDeployment[] };
  const deployments = payload.deployments ?? [];
  const sinceMs = since !== undefined ? Date.parse(since) : undefined;

  const matches = deployments.filter((deployment) => {
    if (!deployment.uid || deployment.uid === after) {
      return false;
    }
    if (sinceMs !== undefined && (deployment.createdAt === undefined || deployment.createdAt < sinceMs)) {
      return false;
    }
    return true;
  });

  if (matches.length > 1) return { state: "unknown", message: "Overlapping deployments need live verification." };
  const [match] = matches;
  if (!match) {
    return { state: "pending", message: "Waiting for the new deployment to register." };
  }

  return toDeploymentStatus(match);
}

async function fetchLatestDeployment(projectId: string): Promise<DeploymentStatus> {
  const url = buildUrl("/v6/deployments", { projectId, target: "production", limit: "1" });
  const response = await fetch(url, { headers: authHeaders() });
  if (!response.ok) {
    throw new ApiError(502, "vercel_lookup_failed", "Vercel deployments query failed.");
  }

  const payload = (await response.json()) as { deployments?: RawDeployment[] };
  const latest = payload.deployments?.[0];
  if (!latest) {
    return { state: "unknown", message: "No deployments found for this project." };
  }

  return toDeploymentStatus(latest);
}

/** At most this many production domains are checked; a project with more collects nothing. */
const MAX_LIVE_DOMAINS = 10;

/**
 * When the oldest deployment any of the site's production domains serves now
 * was created, or undefined when that can't be told for every one of them
 * (no token or project, no domain, too many, a failed lookup). It's read
 * from the aliases, not the newest READY deployment: after an Instant
 * Rollback, or with automatic domain assignment off, a newer build can be
 * READY while an older one is live. Never throws.
 */
export async function getLiveDeploymentCreatedAt(expected?: { id: string; host: string }, target?: PublishTarget): Promise<string | undefined> {
  const token = workspaceEnv("VERCEL_TOKEN");
  const projectId = projectIdFor(target);
  if (!token || !projectId) return undefined;
  try {
    const signal = AbortSignal.timeout(4000);
    const get = async <T>(path: string, params: Record<string, string | undefined> = {}): Promise<T | undefined> => {
      const response = await fetch(buildUrl(path, params), { headers: authHeaders(), signal });
      return response.ok ? ((await response.json()) as T) : undefined;
    };
    const listed = await get<{ domains?: Array<{ name?: string; redirect?: string | null; gitBranch?: string | null; customEnvironmentId?: string | null; verified?: boolean }> }>(
      `/v9/projects/${encodeURIComponent(projectId)}/domains`,
      { limit: "100" }
    );
    // Production domains visitors can reach: verified, not a wildcard or a
    // redirect, not tied to a branch or a custom environment.
    const hosts = (listed?.domains ?? [])
      .filter(({ name, redirect, gitBranch, customEnvironmentId, verified }) => name && !name.startsWith("*.") && verified !== false && !redirect && !gitBranch && !customEnvironmentId)
      .map(({ name }) => name as string);
    if (!hosts.length || hosts.length > MAX_LIVE_DOMAINS || (listed?.domains?.length ?? 0) >= 100) return undefined;
    if (expected && !hosts.includes(expected.host)) return undefined;

    const created = await Promise.all(hosts.map(async (host) => {
      const alias = await get<{ deploymentId?: string | null }>(`/v4/aliases/${encodeURIComponent(host)}`);
      if (!alias?.deploymentId || (expected && alias.deploymentId !== expected.id)) return undefined;
      const deployment = await get<{ projectId?: string; readyState?: string; status?: string; createdAt?: number }>(`/v13/deployments/${encodeURIComponent(alias.deploymentId)}`);
      // Like a lookup by id: in workspaces the deployment must be this site's.
      if (!deployment?.createdAt || ((workspacesEnabled() || target === "staging") && deployment.projectId !== projectId)) return undefined;
      return normalizeState(deployment.readyState ?? deployment.status) === "READY" ? deployment.createdAt : undefined;
    }));
    if (created.some((time) => time === undefined)) return undefined;
    return new Date(Math.min(...(created as number[]))).toISOString();
  } catch {
    return undefined;
  }
}

export async function getDeploymentStatus(
  options: DeploymentStatusOptions = {}
): Promise<DeploymentStatus> {
  const { id, after, since } = options;

  if (id !== undefined && !DEPLOYMENT_ID_PATTERN.test(id)) {
    throw new ApiError(400, "invalid_deployment_id", "id must look like a Vercel deployment id (dpl_...).");
  }

  const token = workspaceEnv("VERCEL_TOKEN");
  const projectId = projectIdFor(options.target);

  if (!token || ((id === undefined || workspacesEnabled() || options.target) && !projectId)) {
    return {
      state: "unconfigured",
      message: "Set VERCEL_TOKEN and VERCEL_PROJECT_ID to track deployment status."
    };
  }

  if (id !== undefined) {
    return fetchDeploymentById(id, projectId, options.target);
  }

  // Guard rather than assert: keeps `projectId` a plain `string` below
  // without a non-null assertion.
  if (!projectId) {
    return {
      state: "unconfigured",
      message: "Set VERCEL_TOKEN and VERCEL_PROJECT_ID to track deployment status."
    };
  }

  if (after !== undefined || since !== undefined) {
    return fetchDeploymentAfter(projectId, after, since);
  }

  return fetchLatestDeployment(projectId);
}
