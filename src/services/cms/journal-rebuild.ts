import { setTimeout as wait } from "node:timers/promises";
import type { JournalRebuildFailure, JournalWriteResult, ReportJournalFailures } from "../../domains/cms-schema/index.js";
import { currentProject, currentSite, currentWorkspace, withWorkspace } from "../workspaces.js";
import { journalCollections, journalDependents, selectedJournalSource } from "./project-content.js";

const pending = new Map<string, Promise<boolean>>();

async function productionRebuild() {
  const { requireEnvironment } = await import("../publishing/service.js");
  const { deploymentRevision, verifyDeployments } = await import("../publishing/revision.js");
  const { triggerDeploy } = await import("../vercel.js");
  const { git, address } = await requireEnvironment("production");
  if (verifyDeployments()) await deploymentRevision(undefined, address);
  return (await triggerDeploy("production", git)).triggered;
}

/** Share only requests awaiting dispatch. Later commits need a new build of the newer snapshot. */
function scheduleReader(slug: string, deploy: () => Promise<boolean>) {
  const workspace = currentWorkspace()!.key;
  const project = currentProject()!.key;
  const source = currentSite()!.slug;
  const key = [workspace, project, source, slug].join("/");
  const queued = pending.get(key);
  if (queued) return queued;
  const launch = wait(200).then(async () => {
    pending.delete(key);
    try {
      return await withWorkspace({ headers: { "x-workspace": workspace, "x-site": slug } }, true, () => {
        if (currentProject()?.key !== project || selectedJournalSource() !== source) return false;
        return deploy();
      }, true);
    } catch {
      // Provider responses can contain configuration details. Report just the affected site.
      return false;
    }
  });
  pending.set(key, launch);
  return launch;
}

/** Always awaited after commit. A reader failure must never report a failed content write. */
export async function rebuildJournalReaders(changed: string[], deploy = productionRebuild): Promise<JournalRebuildFailure[]> {
  if (!changed.some((id) => journalCollections.includes(id)) || !currentProject() || currentProject()?.legacy) return [];
  let readers;
  try {
    readers = journalDependents();
  } catch {
    console.warn("[cms] Check the project journal configuration before rebuilding dependent sites.");
    return [{ name: "Shared journal" }];
  }
  const outcomes = await Promise.all(readers.map(async ({ slug, name }) => {
    if (await scheduleReader(slug, deploy)) return [];
    console.warn("[cms] Journal rebuild unconfirmed. Check Publishing on the reader site.", { workspace: currentWorkspace()?.key, slug });
    return [{ name, slug }];
  }));
  return outcomes.flat();
}

export async function rebuildAfterWithdrawal(collection: string, report?: ReportJournalFailures) {
  const failures = await rebuildJournalReaders([collection]);
  if (failures.length) report?.(failures);
}

/** Only clients that understand delivery warnings request the extended result. Never retry a committed write. */
export async function journalWrite<T>(delivery: unknown, write: (report?: ReportJournalFailures) => Promise<T>): Promise<JournalWriteResult<T>> {
  if (delivery !== "1") return write();
  const journalRebuildFailures: JournalRebuildFailure[] = [];
  const committed = await write((readers) => journalRebuildFailures.push(...readers));
  return journalRebuildFailures.length ? { committed, journalRebuildFailures } : committed;
}
