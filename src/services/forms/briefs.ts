import { getCmsAuthMode, getCmsEditors } from "../auth/config.js";
import { agencyEnabled, workspaceEnv, workspacesEnabled } from "../workspaces.js";

/** The anonymous development fallback is inappropriate even for a small private PDF. */
export function briefAccessConfigured() {
  return workspacesEnabled() && (process.env.AUTH_SECRET?.trim().length ?? 0) >= 32 &&
    (agencyEnabled() || (getCmsAuthMode() === "env" && getCmsEditors().length > 0));
}

export function acceptsInquiryBrief() {
  return workspaceEnv("INQUIRY_BRIEFS") === "1" && briefAccessConfigured();
}
