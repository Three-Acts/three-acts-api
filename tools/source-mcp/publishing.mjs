import { z } from "zod";
import { cms, confirm, id, modified, page, site } from "./client.mjs";
import { brief } from "./content.mjs";

const target = z.enum(["production","staging"]);
const revision = z.string().min(1).max(128).optional();
const deployment = z.string().regex(/^dpl_[a-zA-Z0-9]+$/).optional();
const reviewed = z.array(z.strictObject({ collectionId: id, id, modifiedAt: modified })).min(1).max(3000);
const domains = cms + "/publishing/domains";
const domain = { ...site, name: z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/), ...confirm };

export function publishing({ request, read, change }) {
  read("get_publishing", "Inspect domains, verification, destinations and publishing readiness.", site, a => request(a, cms + "/publishing"));
  read("review_queue", "Read the queue. The first page (offset 0) has reviewed, which lists every queued item. " +
    "After inspecting all pages, pass that list unchanged to publish_site, which refuses it if anything changed since. " +
    "items are paged (limit, offset, nextOffset), and long values appear as previews under shortenedValues; " +
    "read get_item or set includeValues for the stored text. If the queue is too large to pass back, review and publish " +
    "one collection at a time with collectionId on both tools. If one collection is still too large, publish it in smaller batches: set all its queued items to draft, " +
    "then queue some, publish them and repeat. Or the user publishes it in Source.",
    { ...site, collectionId: id.optional(), limit: page.limit, offset: page.offset, includeValues: z.boolean().optional() }, async a => {
      const ids = a.collectionId ? [a.collectionId] : (await request(a, cms + "/collections")).filter(c => c.queuedCount > 0).map(c => c.id);
      const items = [], collections = {};
      for (const collectionId of ids) {
        const result = await request(a, cms + "/collections/" + id.parse(collectionId) + "/records", "GET", undefined, { publishStatus: "queued_to_publish" });
        for (const record of result.records) items.push({ collectionId, id: record.id, modifiedAt: record.modifiedAt, values: record.values });
        collections[collectionId] = result.records.length;
      }
      const offset = a.offset ?? 0, end = offset + (a.limit ?? 50);
      // The identities come first, so a client that cuts off a long answer keeps them.
      return { total: items.length, collections,
        // Only the first page: a later read could approve a version that was on no page.
        ...(!offset && { reviewed: items.map(({ collectionId, id, modifiedAt }) => ({ collectionId, id, modifiedAt })) }),
        offset, nextOffset: end < items.length ? end : null,
        items: items.slice(offset, end).map(item => a.includeValues ? item : brief(item)) };
    });
  change("publish_site", "Publish the exact reviewed queue to a configured destination. Staging requires the entire queue. Deploy separately.",
    { ...site, target, collectionId: id.optional(), reviewed, ...confirm },
    a => request(a, cms + "/publish", "POST", { target: a.target, collectionId: a.collectionId, reviewed: a.reviewed }));
  read("prepare_deployment", "Read the target revision and server time before a rebuild.", { ...site, target },
    a => request(a, "/api/deploy", "GET", undefined, { target: a.target }));
  change("deploy_site", "Trigger a configured Vercel rebuild. Pass the revision from publish_site or prepare_deployment.",
    { ...site, target, revision, ...confirm }, a => request(a, "/api/deploy", "POST", { target: a.target, revision: a.revision }));
  change("get_deployment_status", "Poll by deployment id or baseline after and triggered time since. Production readiness may finalize scheduled asset cleanup.",
    { ...site, target, revision, id: deployment, after: deployment, since: z.iso.datetime().optional() },
    a => request(a, "/api/deploy-status", "GET", undefined,
      { target: a.target, revision: a.revision, id: a.id, after: a.after, since: a.since }));
  change("add_domain", "Attach a domain to this website’s project. Review the returned DNS requirements.", domain,
    a => request(a, domains, "POST", { name: a.name }));
  change("remove_domain", "Detach this website domain.", domain, a => request(a, domains + "/" + a.name, "DELETE"));
  for (const [action, description] of [
    ["verify", "Ask the provider to verify the domain."],
    ["primary", "Set the website’s verified primary domain."],
    ["reconcile", "Synchronize the site address with a verified domain."]
  ]) {
    change(action === "primary" ? "set_primary_domain" : action + "_domain", description, domain,
      a => request(a, domains + "/" + a.name + "/" + action, "POST", {}));
  }

  const people = cms + "/people";
  const person = { ...site, personId: z.uuid() };
  read("list_site_users", "List website accounts on auth-enabled sites. For Source editors use list_members.", site, a => request(a, people));
  read("get_site_user", "Read one website account on an auth-enabled site.", person, a => request(a, people + "/" + a.personId));
  change("manage_site_user", "Enable, disable, invite or initiate password reset on an auth-enabled site. May send email.",
    { ...person, action: z.enum(["disable", "enable", "invite", "password-reset"]), ...confirm },
    a => request(a, people + "/" + a.personId + "/" + a.action, "POST", {}));
  change("delete_site_user", "Delete an account on an auth-enabled site.", { ...person, ...confirm },
    a => request(a, people + "/" + a.personId, "DELETE"));
  change("import_site_users", "Import website accounts without passwords on an auth-enabled site.",
    { ...site, people: z.array(z.strictObject({ email: z.email(), name: z.string().min(1), phone: z.string().optional(),
      joinedAt: z.iso.datetime().optional() })).min(1).max(1000), ...confirm }, a => request(a, people + "/import", "POST", { people: a.people }));
  change("invite_site_users", "Send invitations to selected accounts on an auth-enabled site.",
    { ...site, ids: z.array(z.uuid()).min(1).max(1000), ...confirm }, a => request(a, people + "/invite", "POST", { ids: a.ids }));
}
