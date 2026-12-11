import { emptyAgency } from "./empty.js";
import type { AgencyDocument, Person, Site, Workspace } from "./model.js";

/**
 * A fictional agency for the CMS mock and tests: generic people at reserved
 * `.example` domains, never real addresses. Times are relative to `now` so
 * "2 hours ago" stays true whenever the mock starts.
 */
export const SAMPLE_PEOPLE = {
  cameron: { id: "person-cameron", name: "Cameron Cole", email: "cameron@studio.example" },
  ama: { id: "person-ama", name: "Ama Mensah", email: "ama@studio.example" },
  sofia: { id: "person-sofia", name: "Sofia Marin", email: "sofia@studio.example" },
  tom: { id: "person-tom", name: "Tom Becker", email: "tom@studio.example" },
  hannah: { id: "person-hannah", name: "Hannah Reid", email: "hannah@cedarhouse.example" },
  daniel: { id: "person-daniel", name: "Daniel Okoye", email: "daniel@cedarhouse.example" },
  lena: { id: "person-lena", name: "Lena Fischer", email: "lena@cedarhouse.example" }
} as const;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export function sampleAgency(now = new Date()): AgencyDocument {
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const later = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const created = ago(120 * DAY);
  const doc = emptyAgency({ name: "Three Acts Studio", replyTo: "hello@studio.example", teamDomains: ["studio.example"], clientsCanInvite: true });

  const person = (key: keyof typeof SAMPLE_PEOPLE, lastActive?: number): Person => ({
    ...SAMPLE_PEOPLE[key],
    createdAt: created,
    ...(lastActive === undefined ? {} : { lastActiveAt: ago(lastActive) })
  });
  doc.people = [
    person("cameron", 5 * 60 * 1000),
    person("ama", 3 * HOUR),
    person("sofia", 2 * DAY),
    person("tom", 3 * DAY),
    person("hannah", 2 * HOUR),
    person("daniel", 26 * HOUR),
    person("lena", 4 * HOUR)
  ];
  doc.team = [
    { personId: SAMPLE_PEOPLE.cameron.id, role: "owner", joinedAt: created },
    { personId: SAMPLE_PEOPLE.ama.id, role: "admin", joinedAt: created },
    { personId: SAMPLE_PEOPLE.sofia.id, role: "editor", joinedAt: created },
    { personId: SAMPLE_PEOPLE.tom.id, role: "editor", joinedAt: created }
  ];

  const site = (slug: string, name: string, siteUrl?: string): Site => ({ slug, name, ...(siteUrl ? { siteUrl } : {}), createdAt: created });
  const workspace = (key: string, name: string, sites: Site[]): Workspace =>
    ({ key, slug: key, name, createdAt: created, sites, members: [], retiredSiteSlugs: [] });
  const cedar = workspace("cedar-house", "Cedar House", [
    site("careers", "Careers"),
    site("journal", "Journal", "https://journal.cedarhouse.example"),
    site("main", "Main website", "https://cedarhouse.example"),
    site("shop", "Shop", "https://shop.cedarhouse.example")
  ]);
  cedar.members = [
    { personId: SAMPLE_PEOPLE.hannah.id, role: "admin", addedAt: created },
    { personId: SAMPLE_PEOPLE.daniel.id, role: "editor", addedAt: created },
    { personId: SAMPLE_PEOPLE.lena.id, role: "editor", addedAt: ago(10 * 60 * 1000) },
    { personId: SAMPLE_PEOPLE.tom.id, role: "editor", addedAt: created }
  ];
  const fieldwork = workspace("fieldwork-studio", "Fieldwork Studio", [
    site("main", "Main website", "https://fieldwork.example"),
    site("journal", "Journal", "https://journal.fieldwork.example")
  ]);
  fieldwork.members = [{ personId: SAMPLE_PEOPLE.sofia.id, role: "editor", addedAt: created }];
  const northline = workspace("northline-goods", "Northline Goods", [
    site("main", "Main website", "https://northline.example"),
    site("shop", "Shop", "https://shop.northline.example"),
    site("wholesale", "Wholesale")
  ]);
  northline.members = [{ personId: SAMPLE_PEOPLE.tom.id, role: "editor", addedAt: ago(DAY) }];
  doc.workspaces = [
    cedar,
    fieldwork,
    workspace("goodlight-market", "Goodlight Market", [site("main", "Main website", "https://goodlight.example")]),
    northline,
    workspace("rivet-works", "Rivet Works", [site("main", "Main website", "https://rivetworks.example")]),
    workspace("stillwater-house", "Stillwater House", [
      site("main", "Main website", "https://stillwater.example"),
      site("bookings", "Bookings", "https://book.stillwater.example")
    ])
  ];

  doc.invitations = [
    {
      id: "inv-priya",
      email: "priya@studio.example",
      target: { kind: "team", role: "editor", workspaceKeys: ["cedar-house", "rivet-works"] },
      invitedBy: SAMPLE_PEOPLE.cameron.id,
      createdAt: ago(2 * DAY),
      sentAt: ago(2 * DAY),
      expiresAt: later(12 * DAY),
      nonce: "sample-priya"
    },
    {
      id: "inv-marco",
      email: "marco@cedarhouse.example",
      target: { kind: "workspace", workspaceKey: "cedar-house", role: "editor" },
      invitedBy: SAMPLE_PEOPLE.hannah.id,
      createdAt: ago(DAY),
      sentAt: ago(DAY),
      expiresAt: later(13 * DAY),
      nonce: "sample-marco"
    }
  ];

  doc.activity = [
    { id: "act-1", at: ago(2 * 60 * 1000), kind: "invitation_accepted", actorId: SAMPLE_PEOPLE.lena.id, workspaceKey: "cedar-house", subjectId: SAMPLE_PEOPLE.cameron.id },
    { id: "act-2", at: ago(HOUR), kind: "site_published", actorId: SAMPLE_PEOPLE.daniel.id, workspaceKey: "cedar-house", siteSlug: "journal" },
    { id: "act-3", at: ago(DAY), kind: "workspace_access_granted", actorId: SAMPLE_PEOPLE.ama.id, workspaceKey: "northline-goods", subjectId: SAMPLE_PEOPLE.tom.id },
    { id: "act-4", at: ago(2 * DAY), kind: "site_added", actorId: SAMPLE_PEOPLE.daniel.id, workspaceKey: "cedar-house", siteSlug: "careers" }
  ];
  doc.readMarkers = { [SAMPLE_PEOPLE.cameron.id]: ago(3 * HOUR) };
  return doc;
}
