import type { AuthUser, SessionResponse } from "@three-acts/auth";
import { ok, withApi } from "../_lib/http";
import { authenticate, cmsPerson } from "../_lib/auth/sessions";
import { agencyEnabled } from "../_lib/workspaces";

/** With the agency store on, a CMS session also needs its person to still exist and have access. */
async function currentUser(user: AuthUser | null): Promise<AuthUser | null> {
  if (user?.scope !== "cms" || !agencyEnabled()) return user;
  const { loadAgency } = await import("../_lib/agency/service");
  const { doc } = await loadAgency();
  const person = cmsPerson(doc, user);
  return person ? { ...user, name: person.name } : null;
}

/**
 * GET /api/auth/session -> { user: AuthUser | null }
 *
 * Never 401s: a missing, malformed, or expired bearer token simply yields
 * `{ user: null }`, matching `authenticate`'s "never throws" contract. Used
 * by both apps' `AuthClient.restore()` to revalidate a cached session.
 */
export default withApi(["GET"], async (request, response) => {
  const body: SessionResponse = { user: await currentUser(authenticate(request)) };
  ok(response, body);
}, "optional");
