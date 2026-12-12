import type { AuthUser, SessionResponse } from "../../domains/auth/index.js";
import { ok, withApi } from "../../services/http.js";
import { activeShopUser, authenticate, cmsPerson } from "../../services/auth/sessions.js";
import { agencyEnabled } from "../../services/workspaces.js";

/** With the agency store on, a CMS session also needs its person to still exist and have access. */
async function currentUser(user: AuthUser | null): Promise<AuthUser | null> {
  if (user?.scope !== "cms" || !agencyEnabled()) return user;
  const { loadAgency } = await import("../../services/agency/service.js");
  const { doc } = await loadAgency({ fresh: true });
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
  const user = authenticate(request);
  const body: SessionResponse = { user: user?.scope === "shop" ? await activeShopUser(request) : await currentUser(user) };
  ok(response, body);
}, "optional");
