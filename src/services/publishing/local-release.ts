import { randomUUID } from "node:crypto";
import { previousArticleSlugs } from "../../contracts/content/index.js";
import type { AuthUser } from "../../domains/auth/index.js";
import {
  CmsError, type LocalRelease, type LocalReleaseAction, type LocalReleaseStatus,
  type LocalReleaseZone, type ReviewedRecord
} from "../../domains/cms-schema/index.js";
import { getCmsAuthMode, getCmsEditors } from "../auth/config.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { getDataStore } from "../cms/resolve-store.js";
import { validatedQueue } from "../cms/service.js";
import { hookFor, projectIdFor } from "../vercel.js";
import { isHosted, workspacesEnabled } from "../workspaces.js";
import { buildLocalContent, inspectSelection, sameContent, validateLocalReferences, type LocalSnapshot, type Selection } from "./local-snapshot.js";

export function localScheduleAvailable(actor: AuthUser) {
  return process.env.CMS_LOCAL_SCHEDULE === "1" && !isHosted() && !workspacesEnabled() &&
    process.env.CMS_DATA_BACKEND === "memory" && getDataStore() instanceof MemoryDataStore &&
    !projectIdFor() && !projectIdFor("staging") && !hookFor() && !hookFor("staging") && !process.env.STAGING_CONTENT_SECRET &&
    Boolean(process.env.AUTH_SECRET?.trim()) && getCmsAuthMode() === "env" && actor.scope === "cms" &&
    actor.id === `cms:${actor.email}` && getCmsEditors().some(({ email }) => email === actor.email);
}

/** Limit the pilot to two non-DST clocks. Never use the API machine's time zone. */
function launchTime(local: string, zone: LocalReleaseZone) {
  const offset = zone === "UTC" ? "Z" : zone === "Africa/Johannesburg" ? "+02:00" : null;
  if (!offset || typeof local !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local) ||
      !Number.isFinite(Date.parse(local + "Z")) || new Date(local + "Z").toISOString().slice(0, 16) !== local) {
    throw new CmsError("validation", "Choose a valid local date, time and time zone.");
  }
  const at = Date.parse(local + offset);
  if (at <= Date.now()) throw new CmsError("validation", "Choose a future time in the selected time zone.");
  return new Date(at).toISOString();
}

type Review = {
  actor: AuthUser;
  release: LocalRelease;
  selection: Selection;
  snapshot: LocalSnapshot;
  promoted?: LocalSnapshot;
  artifact?: string;
};

const conflict = () => new CmsError("conflict", "The local release changed. Check its status and review again.");

/** One in-process release per disposable memory store. No dependency on an open browser. */
export class LocalScheduler {
  private readonly instance = randomUUID();
  private current?: Review;
  private timer?: NodeJS.Timeout;

  constructor(private readonly store: MemoryDataStore, private readonly build = buildLocalContent) {}

  afterManualPublish() {
    if (this.current) this.check(this.current);
  }

  private finish(review: Review, status: LocalRelease["status"]) {
    clearTimeout(this.timer);
    review.release.status = status;
  }

  private check(review: Review) {
    const { release, selection } = review;
    if (release.status !== "scheduled" && release.status !== "staged") return;
    try {
      const { changed, ids, snapshot, supersededAt } = inspectSelection(this.store, selection);
      if (supersededAt) {
        release.publishedAt = supersededAt;
        this.finish(review, "superseded");
      } else if (!localScheduleAvailable(review.actor) || getDataStore() !== this.store) {
        this.finish(review, "denied");
      } else if (changed.length || !sameContent(snapshot, review.snapshot)) {
        release.changed = changed;
        this.finish(review, "stale");
      } else {
        return ids;
      }
    } catch {
      // A changed redirect graph or an invalidated collection must never escape a timer.
      this.finish(review, "stale");
    }
  }

  private async stage(actor: AuthUser, reviewed: ReviewedRecord[]) {
    const previous = this.current;
    const priorStatus = previous?.release.status;
    if (priorStatus === "scheduled") throw conflict();
    if (!Array.isArray(reviewed) || !reviewed.length) throw new CmsError("validation", "Queue at least one change before staging.");
    const { collections, queued } = await validatedQueue(undefined, reviewed);
    const selection = collections.flatMap((collection) => (queued.get(collection.id) ?? []).map((record) => {
      const title = String(record.values[collection.titleField ?? "title"] || collection.label);
      const from = collection.id === "articles" && record.liveValues?.slug;
      if (!from || from === record.values.slug) return { collection, record, title };
      const note = previousArticleSlugs(record.values.previousSlugs).includes(String(from)) ? "permanent redirect" : "no redirect";
      return { collection, record, title: `${title} · /blog/${from} → /blog/${record.values.slug} (${note})` };
    }));
    const { snapshot, changed } = inspectSelection(this.store, selection);
    if (changed.length) throw conflict();
    await validateLocalReferences(snapshot, selection);
    // Staging can overlap another editor's approval. Never displace an active timer.
    if (this.current !== previous || this.current?.release.status !== priorStatus) throw conflict();
    const release: LocalRelease = { revision: randomUUID(), status: "staged", titles: selection.map(({ title }) => title) };
    this.current = { actor, release, selection, snapshot };
    this.check(this.current);
  }

  private buildSnapshot(review: Review, capture = false) {
    try {
      // Verify what the public reader sees. A retry never consults later working copies.
      if (capture) review.promoted = inspectSelection(this.store, []).snapshot;
      if (!review.promoted || !sameContent(review.snapshot, review.promoted)) throw new Error("Local content changed during publication.");
      review.artifact = this.build(review.release.revision, review.promoted);
      this.finish(review, "built");
    } catch {
      this.finish(review, "build_failed");
    }
  }

  private arm(review: Review): void {
    if (this.current !== review || review.release.status !== "scheduled") return;
    const at = Date.parse(review.release.scheduledAt!);
    const remaining = at - Date.now();
    // Long delays overflow Node timers. Wake in bounded chunks and always re-read wall time.
    if (remaining > 0) {
      this.timer = setTimeout(() => this.arm(review), Math.min(remaining, 86_400_000));
      this.timer.unref();
      return;
    }
    const ids = this.check(review);
    if (!ids) return;
    if (Date.now() < at) return this.arm(review);
    // No await between the checked effective graph and the commit, across all collections.
    this.store.publishSelection(ids);
    review.release.publishedAt = new Date().toISOString();
    this.buildSnapshot(review, true);
  }

  async request(actor: AuthUser, command?: LocalReleaseAction): Promise<LocalReleaseStatus> {
    if (!localScheduleAvailable(actor) || this.store !== getDataStore()) {
      throw new CmsError("forbidden", "Local scheduling requires a configured editor on a disposable memory site.");
    }
    const previous = this.current;
    if (previous) this.check(previous);
    if (command?.action === "stage") {
      await this.stage(actor, command.reviewed);
    } else if (command !== undefined) {
      if (!command || !previous || command.revision !== previous.release.revision) throw conflict();
      const { release } = previous;
      switch (command.action) {
        case "schedule":
          if (release.status !== "staged" || previous.actor.id !== actor.id) throw conflict();
          release.scheduledAt = launchTime(command.localTime, command.zone);
          release.zone = command.zone;
          release.status = "scheduled";
          this.arm(previous);
          break;
        case "cancel":
          if (release.status !== "scheduled") throw conflict();
          this.finish(previous, "cancelled");
          break;
        case "rebuild":
          if (release.status !== "build_failed") throw conflict();
          this.buildSnapshot(previous);
          break;
        case "download":
          if (release.status === "staged" || release.status === "scheduled") {
            return { instance: this.instance, release, artifact: buildLocalContent(release.revision, previous.snapshot) };
          }
          if (release.status !== "built" || !previous.artifact) throw conflict();
          return { instance: this.instance, release, artifact: previous.artifact };
        default:
          throw new CmsError("validation", "Choose a local release action.");
      }
    }
    return { instance: this.instance, release: this.current?.release };
  }
}

const schedulers = new WeakMap<MemoryDataStore, LocalScheduler>();

/** Settle the timer immediately, even when the editor starts another draft before the next poll. */
export function reconcileLocalSchedule() {
  if (process.env.CMS_LOCAL_SCHEDULE !== "1" || isHosted() || workspacesEnabled()) return;
  const store = getDataStore();
  if (store instanceof MemoryDataStore) schedulers.get(store)?.afterManualPublish();
}

export function localScheduler(actor: AuthUser) {
  if (!localScheduleAvailable(actor)) throw new CmsError("forbidden", "Local scheduling is unavailable.");
  const store = getDataStore();
  if (!(store instanceof MemoryDataStore)) throw new CmsError("forbidden", "Local scheduling requires a memory site.");
  if (!schedulers.has(store)) schedulers.set(store, new LocalScheduler(store));
  return schedulers.get(store)!;
}
