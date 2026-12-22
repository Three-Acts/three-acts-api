import { requireAvailableFiles } from "./asset-uses.js";
import { libraryKey } from "./site-buckets.js";
import { CmsError, type CmsCollection, type CmsRecord } from "../../domains/cms-schema/index.js";
import { getBlobStore, getDataStore } from "./resolve-store.js";
import type { QueuedFileDeletion } from "./store.js";

// Future requests are ineligible for cleanup until a publish *after* that time
// has gone live. Leave room for an in-flight commit before that boundary.
const GRACE_MS = 24 * 60 * 60_000;
const COMMIT_WINDOW_MS = 15 * 60_000;
const uploadPath = /(?:^|\/)media_library\/file\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/[^/]+$/;

export async function stageAsset(url: string): Promise<void> {
  await getDataStore().queueFileDeletions([url], new Date(Date.now() + GRACE_MS).toISOString());
}

function receipt(file: unknown) {
  if (typeof file !== "string") return;
  const url = file.replace(/[?#].*$/, "");
  if (!uploadPath.test(url) && !libraryKey.test(url.split("/").at(-1)!)) return;
  const blob = getBlobStore().locate(url);
  const id = blob && (uploadPath.exec(blob.path) ?? libraryKey.exec(blob.path))?.[1];
  if (id) return { id, url };
}

async function pending(url: string): Promise<QueuedFileDeletion | undefined> {
  const [entry] = await getDataStore().listFileDeletions({ url, limit: 1 });
  if (entry && !entry.publishedAt && Date.parse(entry.requestedAt) > Date.now() + COMMIT_WINDOW_MS) return entry;
}

function expired(): never {
  throw new CmsError("validation", "This upload is no longer pending. Choose the file again.");
}

export async function replacementReceipt(file: unknown) {
  const upload = receipt(file);
  if (upload) return await pending(upload.url) ?? expired();
}

/** A failed acknowledgement is safe. The collector checks references again. */
export async function confirmAsset(entry: QueuedFileDeletion): Promise<void> {
  await getDataStore().dropFileDeletions([entry]).catch((error: unknown) => console.error("[cms] could not clear the staged upload", error));
}

/** The site's primary key serialises overlapping POSTs, even across API instances. */
export async function createLibraryAsset(collection: CmsCollection, values: CmsRecord["values"]): Promise<CmsRecord> {
  const store = getDataStore();
  const upload = receipt(values.file);
  const row = { publishStatus: "not_published" as const, values };
  if (!upload) {
    await requireAvailableFiles([values]);
    return (await store.insertRecords(collection, [row]))[0];
  }
  const { id, url } = upload;
  const entry = await pending(url);
  if (entry) {
    try {
      const [saved] = await store.insertRecords(collection, [{ ...row, id }]);
      await confirmAsset(entry);
      return saved;
    } catch (error) {
      // A competing request may have committed while this one was running.
      const existing = await store.getRecord(collection, id);
      if (existing && existing.values.file === values.file) return existing;
      throw error;
    }
  }
  const existing = await store.getRecord(collection, id);
  if (existing && existing.values.file === values.file) return existing;
  if (existing) throw new CmsError("conflict", "The file has since been replaced.");
  return expired();
}
