import type { PublishTarget, ReviewedRecord } from "../../domains/cms-schema/index.js";
import { loadAgency, recordSitePublish } from "../agency/service.js";
import { collectDeletedFilesQuietly, publishQueued } from "../cms/service.js";
import { ApiError, toApiError } from "../http.js";
import { getDeploymentStatus, triggerDeploy } from "../vercel.js";
import { agencyEnabled, configuredWorkspaces, environmentPrefix, siteKey, withWorkspace } from "../workspaces.js";
import { deploymentRevision, verifiedLiveSince, verifyDeployments } from "./revision.js";
import { canSchedule, scheduleDatabase, scheduleTable, unavailable } from "./schedules.js";
import { requireEnvironment } from "./service.js";
import { readStaging, stageReviewed } from "./staging.js";
import { stagingLive } from "./targets.js";

type Build = { id?: string; after?: string; since: string; revision: string };
type Job = {
  id: string;
  site: string;
  actor: { id: string; email: string };
  target: PublishTarget;
  version: string;
  reviewed: ReviewedRecord[];
} & ({ status: "running" } | { status: "deploying"; deployment: Build });

type Outcome =
  | { status: "failed"; message: string }
  | { status: "deploying"; deployment: Build }
  | { status: "published" };

async function start(job: Job): Promise<Outcome> {
  if (!canSchedule(job.actor)) {
    return { status: "failed", message: "The scheduling editor no longer has access to this site." };
  }
  const { target, version, reviewed } = job;
  let promoted = false;
  try {
    await requireEnvironment(target, version);
    const result = target === "staging" ? await stageReviewed(reviewed, "selected") :
      await publishQueued(undefined, reviewed, "selected");
    promoted = true;
    if (target === "production" && agencyEnabled()) await recordSitePublish(job.actor.id);
    // Recheck the exact destination and snapshot before triggering a build,
    // just as the interactive publish and deploy requests do.
    const { git, address } = await requireEnvironment(target, version);
    if (!result.revision || result.published !== reviewed.length) unavailable();
    let revision = result.revision;
    if (target === "staging") {
      if ((await readStaging()).revision !== revision) throw new Error("Staging was replaced.");
    } else if (verifyDeployments()) {
      revision = await deploymentRevision(revision, address);
    }
    const build = await triggerDeploy(target, git, revision);
    if (!build.triggered) throw new Error("Build was not triggered.");
    return {
      status: "deploying",
      deployment: { revision, id: build.deploymentId, after: build.baselineDeploymentId, since: build.triggeredAt }
    };
  } catch (error) {
    if (promoted) {
      return { status: "failed", message: "Content updated. Check the deployment before rebuilding the site." };
    }
    const reason = toApiError(error);
    if (reason instanceof ApiError && reason.status < 500) {
      return { status: "failed", message: "The content or destination changed. Review the items and schedule again." };
    }
    return { status: "failed", message: "Could not confirm publication. Check the destination and saved versions before trying again." };
  }
}

/** Poll on later ticks. READY alone does not prove which revision the address serves. */
async function poll(job: Job & { status: "deploying" }): Promise<Outcome | undefined> {
  const { target, deployment: { id, after, since, revision } } = job;
  const build = await getDeploymentStatus({ target, id, after, since });
  if (build.state === "ERROR" || build.state === "CANCELED") {
    return { status: "failed", message: "Content updated, but the build failed or was cancelled. Check Vercel before rebuilding." };
  }
  if (build.state !== "READY") return;
  const { address } = await requireEnvironment(target, job.version);
  if (target === "staging") {
    if (!await stagingLive(build.id, revision, address)) return;
  } else if (verifyDeployments()) {
    const live = await verifiedLiveSince(build.id, revision, { address });
    if (!live) return;
    await collectDeletedFilesQuietly(live);
  }
  return { status: "published" };
}

async function runSite() {
  const db = scheduleDatabase();
  const { data, error } = await db.rpc("cms_tick_schedules", { site_key: siteKey() }).abortSignal(AbortSignal.timeout(8000));
  if (error || !Array.isArray(data)) unavailable();
  // If both targets are due for the same selection, capture staging before
  // production consumes the draft. A polling error must not strand a claim.
  const jobs = (data as Job[]).sort((a, b) => Number(a.target === "production") - Number(b.target === "production"));
  let failed = false;
  for (const job of jobs) {
    try {
      if (job.site !== siteKey() || (job.status !== "running" && job.status !== "deploying")) unavailable();
      const outcome = job.status === "deploying" ? await poll(job) : await start(job);
      if (!outcome) continue;
      const result = await db.from(scheduleTable).update(outcome)
        .eq("site", siteKey()).eq("id", job.id).eq("status", job.status)
        .abortSignal(AbortSignal.timeout(5000));
      if (result.error) unavailable();
    } catch {
      failed = true;
    }
  }
  if (failed) unavailable();
}

/** Select sites from the authoritative directory. Caller headers never choose a tenant. */
export async function runPublicationSchedules() {
  const workspaces = agencyEnabled() ? (await loadAgency({ fresh: true })).doc.workspaces : configuredWorkspaces();
  const pending = workspaces.flatMap(workspace => workspace.sites.flatMap(site =>
    process.env[environmentPrefix(workspace.key, site.slug) + "SUPABASE_URL"] ?
      [{ "x-workspace": workspace.key, "x-site": site.slug }] : []));
  const sites = pending.length;
  let errors = 0;
  async function worker() {
    for (let headers = pending.shift(); headers; headers = pending.shift()) {
      try {
        await withWorkspace({ headers }, true, runSite, true);
      } catch {
        ++errors;
        console.error("[publish worker] Could not check site", headers["x-workspace"], headers["x-site"]);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, sites) }, worker));
  if (errors) throw new ApiError(503, "schedule_check_failed", "Could not check all sites. Check the publishing worker logs.");
  return { sites };
}
