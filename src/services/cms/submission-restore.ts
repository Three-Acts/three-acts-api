import { createHash } from "node:crypto";
import { CmsError, type CmsCollection, type CmsRecord, type ImportRecordsOptions } from "../../domains/cms-schema/index.js";
import { siteKey } from "../workspaces.js";
import type { CmsDataStore } from "./store.js";

// An operation owns a position, even if a later request changes that row.
// The submission ID also binds every position to the complete ordered batch.
function uuid(parts: unknown[]): string {
  const bytes = createHash("sha256").update(JSON.stringify(parts)).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function submissionRestore(store: CmsDataStore, collection: CmsCollection, rows: CmsRecord["values"][], options: ImportRecordsOptions, limit: number) {
  const operation = options.restore;
  if (operation === undefined) return null;
  if (!operation || collection.id !== "form-submissions" || options.onExisting || options.downloadImages ||
      typeof operation.id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(operation.id) ||
      !Number.isInteger(operation.count) || operation.count < 1 || operation.count > limit ||
      (operation.checkOnly !== undefined && typeof operation.checkOnly !== "boolean") ||
      rows.length !== (operation.checkOnly ? 0 : operation.count) ||
      rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new CmsError("validation", "Choose a valid submission restore and its original rows.");
  }
  const scope = [siteKey(), collection.id, operation.id.toLowerCase()];
  const digest = uuid(["batch", rows.map((row) => Object.keys(row).sort().map((key) => [key, row[key]]))]);
  const positions = Array.from({ length: operation.count }, (_, index) => ({
    id: uuid(["restore", scope, index]),
    submissionId: `sub_${uuid(["submission", scope, index, digest])}`
  }));

  return {
    positions,
    async previous(): Promise<CmsRecord[] | null> {
      const records = store.recordsByIds
        ? await store.recordsByIds(collection, positions.map(({ id }) => id))
        : (await store.listRecords(collection, {})).records;
      const byId = new Map(records.map((record) => [record.id, record]));
      const found = positions.flatMap(({ id }) => byId.get(id) ?? []);
      if (operation.checkOnly) return found;
      if (!found.length) return null;
      if (found.length !== positions.length || found.some((record, index) => record.values.submissionId !== positions[index].submissionId)) {
        throw new CmsError("conflict", "This import has already been used. Check the previous import before starting another.");
      }
      return found;
    }
  };
}
