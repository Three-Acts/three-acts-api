import type { AgencyDocument, AgencySettings } from "./model.js";

/** A document with settings and nothing else. Add the owner before storing it. */
export function emptyAgency(settings: Partial<AgencySettings> & Pick<AgencySettings, "name">): AgencyDocument {
  return {
    schema: 1,
    settings: { teamDomains: [], clientsCanInvite: true, ...settings },
    people: [],
    team: [],
    workspaces: [],
    invitations: [],
    activity: [],
    readMarkers: {},
    retiredWorkspaceKeys: []
  };
}
