import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { TrainingResource, TrainingResponse } from "../../contracts/auth/api-contract.js";
import { ApiError } from "../http.js";
import { isHosted, siteKey, workspaceEnv, workspacesEnabled } from "../workspaces.js";

type TrainingSite = { key: string; file: string };
type TrainingFile = {
  site: string;
  grants: Record<string, "member" | "mentor">;
  lesson: string;
  guide: string;
};

/** Only a registered local site can opt in. The file stays outside the public content store. */
export function trainingSite(): TrainingSite {
  const file = workspaceEnv("TRAINING_PILOT_FILE");
  if (isHosted() || !workspacesEnabled() || !file) {
    throw new ApiError(404, "feature_disabled", "Training is unavailable on this site.");
  }
  return { key: siteKey(), file };
}

function validFile(value: Partial<TrainingFile> | null, key: string): value is TrainingFile {
  return value?.site === key &&
    typeof value.lesson === "string" && value.lesson.trim() !== "" &&
    typeof value.guide === "string" && value.guide.trim() !== "" &&
    typeof value.grants === "object" && value.grants !== null && !Array.isArray(value.grants) &&
    Object.values(value.grants).every((role) => role === "member" || role === "mentor");
}

async function loadTraining({ key, file }: TrainingSite): Promise<TrainingFile> {
  try {
    if (isAbsolute(file)) {
      const data = JSON.parse(await readFile(file, "utf8")) as Partial<TrainingFile> | null;
      if (validFile(data, key)) return data;
    }
  } catch {
    // Avoid exposing the local path, grant roster or content in parse errors.
  }
  throw new ApiError(503, "training_unavailable", "Training is temporarily unavailable.");
}

export async function readTraining(site: TrainingSite, customerId: string | undefined, resource: TrainingResource): Promise<TrainingResponse> {
  // Read grants and text together on every request, including repeated downloads.
  const data = await loadTraining(site);
  const role = customerId && Object.hasOwn(data.grants, customerId) ? data.grants[customerId] : undefined;
  if (!role) {
    throw new ApiError(403, "training_forbidden", "This account needs membership on this site.");
  }
  if (resource === "guide" && role !== "mentor") {
    throw new ApiError(403, "training_mentor_required", "Your lesson is available. The exercise sheet requires mentor access.");
  }
  return { resource, text: data[resource] };
}
