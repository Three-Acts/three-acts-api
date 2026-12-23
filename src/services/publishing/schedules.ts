import { timingSafeEqual } from "node:crypto";
import type { AuthUser } from "../../domains/auth/index.js";
import { canOpenSite, canSignIn, findPerson } from "../../domains/agency/index.js";
import type { PublicationSchedule, ReviewedRecord, ScheduledItem, SchedulePublication } from "../../domains/cms-schema/index.js";
import { getCmsEditors } from "../auth/config.js";
import { getDataStore } from "../cms/resolve-store.js";
import { validatedQueue } from "../cms/service.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { agencyEnabled, currentAgency, currentSite, sharedCms, requireWorkspace, siteKey, workspacesEnabled } from "../workspaces.js";
import { requireEnvironment } from "./service.js";

type Actor = Pick<AuthUser, "id" | "email">;

export const scheduleTable = "cms_publication_schedules";

export function scheduleDatabase() {
  if (sharedCms()) unavailable();
  const db = getServiceClient();
  // A file-backed CMS can also have Supabase credentials for media. Only
  // a store with atomic publication revisions can safely run durable jobs.
  if (!db || !getDataStore().publishReviewed || !getDataStore().publishSelected) unavailable();
  return db;
}

export function unavailable(): never {
  throw new ApiError(503, "scheduling_unavailable", "Check this site's scheduling migration and database connection.");
}

function cronSecret() {
  const secret = process.env.CRON_SECRET;
  if (!secret || !/^[!-~]{32,512}$/.test(secret)) {
    throw new ApiError(503, "scheduling_unconfigured", "Configure a private scheduling secret and the scheduled workers.");
  }
  return secret;
}

export function schedulingConfigured(): boolean {
  try {
    cronSecret();
    scheduleDatabase();
    return true;
  } catch {
    return false;
  }
}

export function checkCronSecret(header?: string) {
  const expected = Buffer.from("Bearer " + cronSecret());
  const actual = Buffer.from(header ?? "");
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
    throw new ApiError(401, "unauthorized", "A worker credential is required.");
  }
}

/** Re-evaluate the editor's authority against the current site without retaining a bearer token. */
export function canSchedule(actor: Actor) {
  const workspace = requireWorkspace();
  if (agencyEnabled()) {
    const doc = currentAgency();
    const entry = doc?.workspaces.find(({ key }) => key === workspace.key);
    // A stored actor has no session to compare. A request's session was checked
    // before it got here; the worker needs the person and their access today.
    return Boolean(doc && entry && findPerson(doc, actor.id)?.email === actor.email.trim().toLowerCase() &&
      canSignIn(doc, actor.id) && canOpenSite(doc, actor.id, entry, currentSite()?.slug ?? ""));
  }
  const email = actor.email.trim().toLowerCase();
  return actor.id === "cms:" + email && getCmsEditors().some(editor => editor.email === email) &&
    (!workspacesEnabled() || workspace.members.includes(email));
}

function readSchedule(body: Partial<SchedulePublication>): SchedulePublication {
  const { target, scheduledAt, reviewed, version } = body;
  if ((target !== "production" && target !== "staging") || typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version)) {
    throw new ApiError(400, "invalid_destination", "Review the current staging or production destination.");
  }
  if (typeof scheduledAt !== "string" || !(Date.parse(scheduledAt) > Date.now()) ||
      new Date(scheduledAt).toISOString() !== scheduledAt) {
    throw new ApiError(400, "invalid_schedule", "Choose a future date and time in ISO UTC format.");
  }
  if (!Array.isArray(reviewed) || !reviewed.length || reviewed.length > 3000 ||
      reviewed.some(row => !row || typeof row.id !== "string" || typeof row.collectionId !== "string" || typeof row.modifiedAt !== "string")) {
    throw new ApiError(400, "invalid_schedule", "Review between 1 and 3,000 saved items to schedule.");
  }
  return { target, version, scheduledAt, reviewed: reviewed.map(({ id, collectionId, modifiedAt }) => ({ id, collectionId, modifiedAt })) };
}

async function createSchedule(actor: Actor, body: Partial<SchedulePublication>) {
  const { target, version, scheduledAt, reviewed } = readSchedule(body);
  cronSecret();
  if (!canSchedule(actor)) throw new ApiError(403, "forbidden", "Sign in as a registered editor to schedule publishing.");
  const db = scheduleDatabase();
  const { collections, queued, queues } = await validatedQueue(undefined, reviewed, "selected");
  // Capture labels from validated rows in review order. Reading this job
  // later must never substitute titles from changed or deleted records.
  const labels = new Map<string, Pick<ScheduledItem, "title" | "collectionLabel">>();
  for (const collection of collections) {
    for (const record of queued.get(collection.id) ?? []) {
      const value = record.values[collection.titleField ?? "name"] || record.values.name || record.values.title;
      const title = typeof value === "string" ? Array.from(value.trim()).slice(0, 120).join("") : "";
      labels.set(collection.id + ":" + record.id, { title: title || "Untitled", collectionLabel: collection.label });
    }
  }
  const items = reviewed.map(item => {
    const label = labels.get(item.collectionId + ":" + item.id);
    if (!label) throw new ApiError(409, "conflict", "Review the latest saved items before scheduling.");
    return { ...item, ...label };
  });
  if (Buffer.byteLength(JSON.stringify(items)) > 3 * 1024 * 1024) {
    throw new ApiError(413, "schedule_too_large", "Schedule fewer items at once.");
  }
  await requireEnvironment(target, version);
  const { error } = await db.from(scheduleTable).insert({
    site: siteKey(), actor: { id: actor.id, email: actor.email }, target, version, title: items[0].title,
    scheduled_at: scheduledAt, reviewed: items, queues
  }).abortSignal(AbortSignal.timeout(5000));
  if (error?.code === "PT503") {
    throw new ApiError(503, "scheduler_offline", "The publishing worker is offline. Check the schedule service before trying again.");
  }
  if (error?.code === "PT400") throw new ApiError(400, "invalid_schedule", "Choose a time further in the future.");
  if (error?.code === "PT409") throw new ApiError(409, "schedule_conflict", "Check existing schedules before scheduling these items.");
  if (error) unavailable();
}

function validateScheduleId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new ApiError(400, "invalid_schedule", "Select a scheduled publication.");
  }
}

/** Only the requested site's labels and version references, never actor or deployment details. */
export async function scheduleItems(id: unknown): Promise<{ items: ScheduledItem[] }> {
  validateScheduleId(id);
  const { data, error } = await scheduleDatabase().from(scheduleTable).select("title,reviewed")
    .eq("site", siteKey()).eq("id", id).abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  if (error) unavailable();
  if (!data) throw new ApiError(404, "schedule_missing", "Schedule not found on this site.");
  const items = (data.reviewed as ScheduledItem[]).map(({ collectionId, id, modifiedAt, title, collectionLabel }, index) => ({
    collectionId, id, modifiedAt, collectionLabel: collectionLabel || collectionId,
    title: title || (index === 0 ? data.title : id)
  }));
  return { items };
}

async function cancelSchedule(id: unknown) {
  validateScheduleId(id);
  const { data, error } = await scheduleDatabase().from(scheduleTable).update({ status: "cancelled" })
    .eq("site", siteKey()).eq("id", id).eq("status", "scheduled").select("id").abortSignal(AbortSignal.timeout(5000));
  if (error) unavailable();
  if (!data.length) throw new ApiError(409, "schedule_conflict", "This schedule is no longer pending. Refresh to see its status.");
}

export async function editSchedule(actor: Actor, body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_schedule", "Review a publication to schedule it.");
  }
  if ("cancel" in body) return cancelSchedule(body.cancel);
  await createSchedule(actor, body);
}

/** Return every pending job plus recent outcomes, without exposing editor or deployment metadata. */
export async function listSchedules(): Promise<{ schedules: PublicationSchedule[] }> {
  const query = () => scheduleDatabase().from(scheduleTable)
    .select("id,title,target,status,message,createdAt:created_at,scheduledAt:scheduled_at,itemCount:item_count,first:reviewed->0")
    .eq("site", siteKey());
  const [active, history] = await Promise.all([
    query().in("status", ["scheduled", "running", "deploying"]).order("scheduled_at").abortSignal(AbortSignal.timeout(5000)),
    query().in("status", ["failed", "cancelled", "published"]).order("scheduled_at", { ascending: false })
      .limit(25).abortSignal(AbortSignal.timeout(5000))
  ]);
  if (active.error || history.error) unavailable();
  // A tick may finish a build between the two reads. Prefer its final state.
  const completed = new Set(history.data.map(row => row.id));
  const rows = [...active.data.filter(row => !completed.has(row.id)), ...history.data];
  const schedules = rows.map(({ first, message, ...row }) => {
    const { collectionId, id, modifiedAt } = first as ReviewedRecord;
    return { ...row, reviewed: [{ collectionId, id, modifiedAt }], ...(message ? { message } : {}) };
  });
  return { schedules };
}
