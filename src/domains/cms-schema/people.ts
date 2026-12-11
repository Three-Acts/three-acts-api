import { CmsError } from "./errors.js";
import type { SitePerson, SitePersonAction } from "./types.js";

/**
 * What an action does to a person, or why it can't. The API and the mock
 * backend both apply it, so their refusals read the same.
 */
export function applyPersonAction(person: SitePerson, action: SitePersonAction): SitePerson {
  switch (action) {
    case "disable":
      if (person.status === "disabled") throw new CmsError("validation", `${person.name} is already disabled.`);
      return { ...person, status: "disabled" };
    case "enable":
      if (person.status !== "disabled") throw new CmsError("validation", `${person.name} isn’t disabled.`);
      return { ...person, status: person.signInMethod || person.lastSignedInAt ? "active" : "invited" };
    case "password-reset":
      if (person.status !== "active") throw new CmsError("validation", `Only active accounts can reset a password. ${person.name} is ${person.status}.`);
      if (person.signInMethod && person.signInMethod !== "password") {
        throw new CmsError("validation", `${person.name} signs in with ${person.signInMethod === "google" ? "Google" : "a magic link"}, so there’s no password to reset.`);
      }
      return person;
    case "invite":
      if (person.status !== "invited") throw new CmsError("validation", `${person.name} already has an account.`);
      return person;
  }
}
