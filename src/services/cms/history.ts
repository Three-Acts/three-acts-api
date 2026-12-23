import { CmsError, hasPublishWorkflow, sameRecordValues, type CmsRecord, type VersionPage } from "../../domains/cms-schema/index.js";
import { assertRestorableAssets } from "./asset-uses.js";
import { getDataStore } from "./resolve-store.js";
import { siteWrite } from "./shared-store.js";
import { getCollectionOrThrow, getRecord, saveRecord, siteSettingsAnalyticsDisabled, withoutAnalyticsSettings } from "./service.js";
import { supportsVersions, versionValues, type RecordVersion, type VersionQuery } from "./versions.js";

const PAGE_SIZE = 20;
const PAGE_BYTES = 2 * 1024 * 1024;

async function historyFor(collectionId: string, recordId: string, query: VersionQuery) {
  const collection = getCollectionOrThrow(collectionId);
  if (!supportsVersions(collection)) throw new CmsError("not_found", "Version history is unavailable for this collection.");
  const store = getDataStore();
  if (!store.listVersions) throw new CmsError("unavailable", "This store does not support version history.");
  const current = await getRecord(collectionId, recordId);
  const visible = (values: CmsRecord["values"]) => versionValues(collection,
    siteSettingsAnalyticsDisabled(collectionId) ? withoutAnalyticsSettings(values) : values, "read", current.values);
  const rows = await store.listVersions(collection, recordId, query);
  const versions = rows.map(version => ({ ...version, values: visible(version.values) }));
  return { current, collection, versions };
}

export async function listRecordVersions(collectionId: string, recordId: string, offset = 0): Promise<VersionPage> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - PAGE_SIZE) {
    throw new CmsError("validation", "Use a valid history offset.");
  }
  const { versions } = await historyFor(collectionId, recordId, { offset, limit: PAGE_SIZE + 1 });
  // Rich text can be large. Advance by the actual number returned, always at least one when present.
  const page: RecordVersion[] = [];
  let budget = PAGE_BYTES;
  for (const version of versions) {
    budget -= Buffer.byteLength(JSON.stringify(version));
    if (page.length === PAGE_SIZE || (page.length && budget < 0)) break;
    page.push(version);
  }
  return { versions: page, hasMore: page.length < versions.length };
}

export function restoreRecordVersion(
  collectionId: string, recordId: string, versionId: string, expectedModifiedAt: string
): Promise<CmsRecord> {
  return siteWrite(() => restoreOnce(collectionId, recordId, versionId, expectedModifiedAt));
}

async function restoreOnce(
  collectionId: string, recordId: string, versionId: string, expectedModifiedAt: string
): Promise<CmsRecord> {
  if (typeof versionId !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(versionId) ||
      typeof expectedModifiedAt !== "string" || !expectedModifiedAt) {
    throw new CmsError("validation", "Choose a version and include the current record modification time.");
  }
  const { current, collection, versions } = await historyFor(collectionId, recordId, { versionId });
  const version = versions[0];
  if (!version) throw new CmsError("not_found", "This version does not belong to the selected record.");
  if (current.modifiedAt !== expectedModifiedAt) throw new CmsError("conflict", "This record changed. Reload before restoring.");

  const values = { ...current.values, ...version.values };
  if (sameRecordValues(values, current.values)) return current;
  await assertRestorableAssets(version.values, current.values);
  // Use the regular validation, reference and optimistic write path. The old
  // working values become the next version, so a restore can itself be undone.
  return saveRecord(collectionId, recordId, {
    ...current, values, publishStatus: hasPublishWorkflow(collection) ? "draft" : current.publishStatus
  }, expectedModifiedAt);
}
