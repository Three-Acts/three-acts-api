import type { CmsRecord } from "../../domains/cms-schema/index.js";

export function isLinkedRedirect(collectionId: string, values: CmsRecord["values"]) {
  return collectionId === "redirect-rules" && String(values.ruleId).startsWith("slug:");
}

export const linkedPaths = ["sourcePath", "targetUrl"];
