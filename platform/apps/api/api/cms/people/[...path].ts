import { SITE_PERSON_ACTIONS, type ImportPeopleBody, type InvitePeopleBody, type SitePersonAction } from "@three-acts/cms-schema";
import { ApiError, ok, readJsonBody, withApi } from "../../_lib/http";
import { requireFeature } from "../../_lib/features";
import { requireAuth } from "../../_lib/auth";
import { deletePerson, getPerson, importPeople, invitePeople, personAction } from "../../_lib/people/service";

/** Vercel gives a catch-all segment as an array; accept a bare string too. */
function segmentsFrom(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((segment): segment is string => typeof segment === "string" && segment.length > 0);
  return typeof raw === "string" ? raw.split("/").filter(Boolean) : [];
}

const isAction = (value: string): value is SitePersonAction => (SITE_PERSON_ACTIONS as readonly string[]).includes(value);

/**
 * GET    /api/cms/people/:personId          -> SitePerson
 * DELETE /api/cms/people/:personId          -> { deleted: true }
 * POST   /api/cms/people/:personId/:action  -> SitePersonActionResult (disable | enable | password-reset | invite)
 * POST   /api/cms/people/import             body ImportPeopleBody -> ImportPeopleResult
 * POST   /api/cms/people/invite             body InvitePeopleBody -> InvitePeopleResult
 * (Person ids are UUIDs, so "import" and "invite" never name a person.)
 */
export default withApi(["GET", "DELETE", "POST"], async (request, response) => {
  requireAuth(request);
  requireFeature("auth");
  const [personId, action, ...rest] = segmentsFrom(request.query.path);
  if (!personId || rest.length > 0) throw new ApiError(404, "not_found", "No such people route.");

  if (action === undefined && request.method === "POST" && (personId === "import" || personId === "invite")) {
    if (personId === "import") {
      ok(response, await importPeople(readJsonBody<ImportPeopleBody>(request).people));
    } else {
      ok(response, await invitePeople(readJsonBody<InvitePeopleBody>(request).ids));
    }
    return;
  }

  if (action === undefined) {
    if (request.method === "GET") {
      ok(response, await getPerson(personId));
      return;
    }
    if (request.method === "DELETE") {
      await deletePerson(personId);
      ok(response, { deleted: true });
      return;
    }
    throw new ApiError(405, "method_not_allowed", "Use GET or DELETE on a person.");
  }

  if (request.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST to run an action.");
  if (!isAction(action)) throw new ApiError(404, "not_found", `Unknown action "${action}".`);
  ok(response, await personAction(personId, action));
}, "required");
