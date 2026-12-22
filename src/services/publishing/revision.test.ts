import assert from "node:assert/strict";
import test from "node:test";
import { buildRevision, deploymentRevision, inspectPublication, publicationFeatureDigest, verificationOrigin, verifiedLiveSince } from "./revision.js";
import { getLiveDeploymentCreatedAt, getDeploymentStatus } from "../vercel.js";

const marker = {
  featureDigest: publicationFeatureDigest(["forms", "auth"]),
  site: "example/portal", revision: "6df485a1-93bf-4ce1-892a-e021608f2a8a",
  sharedContent: { sourceSite: "store", revision: "b19e120c-32d0-486c-a986-4577ea4ac239" }
};
const expected = buildRevision(marker);
const id = "dpl_one";
const when = "2026-12-12T01:00:00.000Z";

test("a canonical-only change requires rebuilding without declaring a failed deployment", async (t) => {
  const previous = process.env;
  process.env = { PUBLISH_VERIFY_ORIGIN: "https://shop.example" };
  t.after(() => { process.env = previous; });
  const current = { ...marker, canonicalOrigin: "https://shop.example" };
  const stale = { ...marker, canonicalOrigin: "https://old.example" };
  const check = (served: unknown) => inspectPublication(id, buildRevision(current), { read: async () => current, live: async () => when, fetchMarker: async () => served });
  assert.notEqual(buildRevision(stale), buildRevision(current));
  assert.deepEqual(await check(stale), { rebuildCanonical: current.canonicalOrigin });
  assert.deepEqual(await check(marker), { rebuildCanonical: current.canonicalOrigin });
  assert.equal(await check({ ...stale, revision: "different" }), undefined);
  assert.equal(await verifiedLiveSince(id, buildRevision(current), { read: async () => current, live: async () => when, fetchMarker: async () => stale }), undefined);
  assert.deepEqual(await check(current), { since: when });
  assert.deepEqual(await check({ ...current, homepageSource: "launch" }), { since: when, homepageSource: "launch" });
  assert.deepEqual(await check({ ...current, homepageSource: "unknown" }), { since: when });
  assert.equal(await check({ ...current, revision: "different", homepageSource: "launch" }), undefined);
});

test("the canonical feature digest distinguishes an editorial build from account and forms builds", () => {
  assert.equal(publicationFeatureDigest(["auth", "forms"]), marker.featureDigest);
  assert.equal(marker.featureDigest, "560069c061b47f38682b7cffe72d74d097d39180b8bbd4a2195cb0e6e1946c54");
  assert.notEqual(publicationFeatureDigest([]), publicationFeatureDigest(["auth"]));
  assert.notEqual(buildRevision({ ...marker, featureDigest: publicationFeatureDigest([]) }), expected);
});

test("publication verification accepts only a configured public HTTPS origin", () => {
  for (const invalid of [undefined, "http://page.example", "https://127.0.0.1", "https://[::1]", "https://localhost", "https://page.example/next", "https://user@page.example", "https://page.example:8443"]) {
    assert.throws(() => verificationOrigin(invalid), { code: "publication_unavailable" });
  }
});

test("a ready build confirms only the requested live site, publication and shared source", async (t) => {
  const previous = process.env.PUBLISH_VERIFY_ORIGIN;
  process.env.PUBLISH_VERIFY_ORIGIN = "https://site.example";
  t.after(() => {
    if (previous === undefined) delete process.env.PUBLISH_VERIFY_ORIGIN;
    else process.env.PUBLISH_VERIFY_ORIGIN = previous;
  });
  const read = async () => marker;
  const live = async () => when;
  const check = (data: unknown) => verifiedLiveSince(id, expected, { read, live, fetchMarker: async () => data });
  assert.equal(await check(marker), when);
  assert.equal(await check({ ...marker, featureDigest: undefined }), undefined);
  assert.equal(await check({ ...marker, featureDigest: publicationFeatureDigest([]) }), undefined);
  assert.equal(await check({ ...marker, site: "other/portal" }), undefined);
  assert.equal(await check({ ...marker, revision: "changed" }), undefined);
  assert.equal(await check({ ...marker, sharedContent: { ...marker.sharedContent, revision: "changed" } }), undefined);
  assert.equal(await check({ ...marker, sharedContent: undefined }), undefined);
  assert.equal(await verifiedLiveSince(id, expected, { read, live: async () => undefined, fetchMarker: read }), undefined);
  assert.equal(await verifiedLiveSince(id, expected, { read: async () => ({ ...marker, revision: "superseded" }), live, fetchMarker: read }), undefined);
  assert.equal(await verifiedLiveSince(id, expected, { read, live, fetchMarker: async () => { throw new Error("offline"); } }), undefined);
  assert.equal(await verifiedLiveSince(id, undefined, { read, live, fetchMarker: read }), undefined);
});

test("overlapping builds and partially switched live aliases cannot confirm the reviewed deployment", async (t) => {
  const old = { ...process.env };
  Object.assign(process.env, { VERCEL_PROJECT_ID: "prj_example", VERCEL_TOKEN: "fixture" });
  t.after(() => { process.env = old; });
  const current = { uid: id, readyState: "READY", createdAt: Date.parse(when), projectId: "prj_example" };
  let other = "dpl_old";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/v6/deployments") return Response.json({ deployments: [current, { ...current, uid: "dpl_two" }] });
    if (path === "/v9/projects/prj_example/domains") return Response.json({ domains: [{ name: "site.example" }, { name: "other.example" }] });
    if (path.startsWith("/v4/aliases/")) return Response.json({ deploymentId: path.endsWith("other.example") ? other : id });
    if (path === "/v13/deployments/" + id) return Response.json(current);
    throw new Error("Unexpected request");
  });
  assert.equal((await getDeploymentStatus({ after: "dpl_old", since: when })).state, "unknown");
  const query = { id, host: "site.example" };
  assert.equal(await getLiveDeploymentCreatedAt(query), undefined);
  other = id;
  assert.equal(await getLiveDeploymentCreatedAt({ ...query, host: "another.example" }), undefined);
  assert.equal(await getLiveDeploymentCreatedAt(query), when);
});

test("a rebuilt site accepts the current CMS revision or prepared deployment token and rejects both when stale", async t => {
  const previous = process.env;
  process.env = { SUPABASE_URL: "https://db.example.org", SUPABASE_SERVICE_ROLE_KEY: "fixture" };
  t.after(() => { process.env = previous; });
  let revision = marker.revision;
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    assert.equal(new URL(input).pathname, "/rest/v1/cms_publication");
    return Response.json({ revision });
  });
  const address = "https://site.example";
  const prepared = await deploymentRevision(undefined, address);
  assert.match(prepared, /^[0-9a-f]{64}$/);
  assert.equal(await deploymentRevision(marker.revision, address), prepared);
  assert.equal(await deploymentRevision(prepared, address), prepared);
  revision = marker.sharedContent.revision;
  await assert.rejects(deploymentRevision(prepared, address), { code: "publication_changed" });
  await assert.rejects(deploymentRevision(marker.revision, address), { code: "publication_changed" });
});
