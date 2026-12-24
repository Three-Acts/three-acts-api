import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { memberPermissions, memberRules } from "./member-access.js";
import type { TrainingResource, TrainingResponse } from "../../contracts/auth/api-contract.js";
import { ApiError } from "../http.js";
import { isHosted, siteKey, workspaceEnv, workspacesEnabled } from "../workspaces.js";

type TrainingSite = { key: string; file: string };
const permissions = { lesson: "lesson.read", guide: "guide.download" } satisfies Record<TrainingResource, string>;
const text = z.string().refine(value => Boolean(value.trim()));
const content = { site: text, lesson: text, guide: text };
const trainingFile = z.union([
  z.strictObject({ ...content, access: memberRules(Object.values(permissions)) }),
  // Keep existing local fixtures working. A file cannot mix the two formats.
  z.strictObject({ ...content, grants: z.record(text, z.enum(["member", "mentor"])) })
]);

/** Only a registered local site can opt in. The file stays outside the public content store. */
export function trainingSite(): TrainingSite {
  const file = workspaceEnv("TRAINING_PILOT_FILE");
  if (isHosted() || !workspacesEnabled() || !file) {
    throw new ApiError(404, "feature_disabled", "Training is unavailable on this site.");
  }
  return { key: siteKey(), file };
}

async function loadTraining({ key, file }: TrainingSite) {
  try {
    if (isAbsolute(file)) {
      const data = trainingFile.parse(JSON.parse(await readFile(file, "utf8")));
      if (data.site === key) return data;
    }
  } catch {
    // Avoid exposing the local path, grant roster or content in parse errors.
  }
  throw new ApiError(503, "training_unavailable", "Training is temporarily unavailable.");
}

export async function readTraining(site: TrainingSite, customerId: string | undefined, resource: TrainingResource): Promise<TrainingResponse> {
  // Read grants and text together on every request, including repeated downloads.
  const data = await loadTraining(site);
  const access = "access" in data ? data.access : {
    groups: { member: [permissions.lesson], mentor: Object.values(permissions) },
    members: Object.fromEntries(Object.entries(data.grants).map(([id, role]) => [id, { groups: [role] }]))
  };
  const allowed = memberPermissions({ site: data.site, access }, site.key, customerId);
  if (!allowed.has(permissions[resource])) {
    if (resource === "guide" && allowed.has(permissions.lesson)) {
      if ("grants" in data) throw new ApiError(403, "training_mentor_required", "Your lesson is available. The exercise sheet requires mentor access.");
      throw new ApiError(403, "training_guide_forbidden", "Your lesson is available. This account cannot download the exercise sheet.");
    }
    throw new ApiError(403, "training_forbidden", "This account does not have access to this material.");
  }
  return { resource, text: data[resource] };
}
