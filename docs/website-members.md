# Website members

Three Acts defines roles and protected resources for a site. The client uses Source to find an account, assign the roles offered for that site, and suspend or restore access. This leaves Source editor permissions and the People invitation process unchanged.

## Enable a website

Use a shared Source site with the **auth** feature and an installed local shop. This also works for an accounts-only site. Apply the [shared database updates](cms/database-updates.md), including [010](../schema/shared/010_member_access.sql) for membership, [011](../schema/shared/011_member_events.sql) for paid grants and [014](../schema/shared/014_site_services.sql) for discovering the enabled settings sections. Install the migrations in sequence. A site using another site's shared project shop cannot manage or read the owning site's memberships here.

Use the existing site-scoped API client with the agency administrator's session and the workspace and site headers. Only agency owners and agency administrators can access `GET /api/cms/member-policy` and `PUT /api/cms/member-policy`. Both return the policy, including private content, so keep this path out of public builds, logs and browser caches. Before first configuration, GET returns version zero and a null policy.

PUT replaces the whole policy. Read the current version before saving, preserve unchanged resources and mappings, and present a conflict for review if the version changed. For example, an initial configuration could be

```json
{
  "version": 0,
  "policy": {
    "permissions": ["lesson.read", "sheet.download"],
    "roles": [
      { "id": "beginner", "label": "Beginner", "permissions": ["lesson.read"], "assignable": true },
      { "id": "advanced", "label": "Advanced", "includes": ["beginner"], "permissions": ["sheet.download"] },
      { "id": "guest-tutor", "label": "Guest tutor", "permissions": ["sheet.download"], "assignable": true }
    ],
    "signup": ["beginner"],
    "resources": [
      { "key": "lesson", "permission": "lesson.read", "content": { "title": "First lesson", "text": "Give an example." } },
      { "key": "sheet", "permission": "sheet.download", "content": "Complete the exercise." }
    ],
    "plans": { "monthly": "advanced" },
    "products": {}
  }
}
```

* The signup roles apply to **all active accounts**, including existing accounts and people who activate an invitation. Use an empty signup list for invitation or payment only.
* Roles can include other roles. A role is locked against manual assignment unless `assignable` is explicitly true. An assignable role can only include other assignable roles. To allow one exception without promoting the person to Advanced, the example offers a Guest tutor role with just the download permission. Omit that role to keep downloads strictly paid.
* Remove a role from all references in the same change. Removed IDs are retired permanently to prevent accidental reactivation of old paid grants. Turning off assignability clears existing manual assignments of that role. Paid and manual grants are independent.
* `products` maps lowercase product UUIDs to roles. `plans` maps external plan keys to roles. These mappings grant nothing until the corresponding verified purchase or subscription is present. A paid grant remains independent of manual assignments. Test mode cannot establish a paid entitlement.
* Optional `ownerId` on a resource is the website identity ID from the membership roster. The person must have both the permission **and** that identity. Use this for individual records.
* Role IDs are lowercase slugs up to 64 characters starting with a letter. Permission and resource keys use lowercase letters and digits, may include dots, hyphens or colons between parts, start with a letter and have at most 128 characters.

## Client actions

Site administrators use `GET /api/cms/members`. The response contains the current policy version, manual roles available to select, labels for role names and the site's account roster. Each row has a version, manually assigned roles, all currently effective roles and the suspension state. A disabled or invited account can be prepared in advance. It has no effective access until active.

To update one person, submit `PATCH /api/cms/members` with only `id`, `roles`, `suspended`, `version` and `policyVersion`. Use the identity ID and versions returned by the roster. Always send the desired manual roles, including unchanged ones. An empty list removes manual grants. Paid, inherited and signup roles are calculated on the server. If a concurrent change produces HTTP 409, refresh before saving. The database records the editor, membership changes and policy versions privately.

Suspension overrides all membership grants, including new renewals, on the next protected request. It leaves the account and its billing state intact. Restoring access re-evaluates current grants. Revocation cannot recall a saved copy. Deleting an identity and registering again produces a new identity without the old manual or paid grants.

## Deliver protected content

Read `GET /api/auth/access` in the signed-in website session for roles, permissions and suspension. Use that response to adjust the interface. Retrieve the actual protected JSON with `GET /api/auth/resources/{key}`. Each request checks the active identity and the current site policy. An invalid session returns HTTP 401. An inaccessible or unknown resource returns HTTP 403. The response contains only the key and authorised content.

For active, unsuspended accounts, the response to `GET /api/auth/access` also contains the current account’s immutable `identityId`. A trusted subscription adapter should call `GET /api/auth/access` itself with the current website session and expected workspace and site. Require an active response with an identity ID and bind that ID and site to the subscription on the server. Ignore any identity or email supplied in form fields. An ID alone never proves access.

Keep the public description and sign-in link in Astro. Load private material at request time, clear it on sign-out and handle a refusal even if the page previously had access. The resource contains JSON, not a protected file store. A public asset URL in protected JSON is still public. Keep sensitive files behind separately authorised delivery. The existing [local training pilot](training-pilot.md) remains a separate fixture.
