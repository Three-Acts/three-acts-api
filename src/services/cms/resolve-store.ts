import { sharedStore } from "./shared-store.js";
import { sharedSiteStore } from "./shared-site-store.js";
import { sharedCms } from "../workspaces.js";
import path from "node:path";
import { MAIN_SITE_SLUG, currentSite, currentWorkspace, requireWorkspace, siteKey, workspaceEnv, workspacesEnabled } from "../workspaces.js";
import { FileBlobStore, FileDataStore, resolveDataDir } from "./file-store.js";
import { MemoryBlobStore, MemoryDataStore } from "./memory-store.js";
import { SupabaseBlobStore, SupabaseDataStore } from "./supabase-store.js";
import { R2BlobStore } from "./r2-blob-store.js";
import type { CmsBlobStore, CmsDataStore } from "./store.js";

type BackendName = "supabase" | "memory" | "file";

function isProduction(): boolean {
  return process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";
}

/**
 * Vercel sets `VERCEL=1` in every deployment environment (production,
 * preview, and its own "development" runtime) and `VERCEL_ENV` to which one.
 * The file store writes to a local directory that doesn't persist reliably
 * (or at all) across serverless invocations, so it must never be picked while
 * running on Vercel, regardless of which `VERCEL_ENV`.
 */
function isVercelEnvironment(): boolean {
  return Boolean(process.env.VERCEL) || Boolean(process.env.VERCEL_ENV);
}

/**
 * Picks the backend for `CMS_DATA_BACKEND` / `CMS_STORAGE_BACKEND`:
 * - "supabase" | "memory" | "file" picks that backend explicitly.
 * - unset defaults to "supabase" when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
 *   are both configured; otherwise "file" outside production/Vercel (so local
 *   dev persists across restarts with zero external services), or "memory"
 *   when running in production or on Vercel (where the file store's directory
 *   isn't durable).
 */
function resolveBackendName(envValue: string | undefined): BackendName {
  if (envValue === "supabase" || envValue === "memory" || envValue === "file") {
    return envValue;
  }

  const supabaseConfigured = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (supabaseConfigured) {
    return "supabase";
  }

  return isProduction() || isVercelEnvironment() ? "memory" : "file";
}

/**
 * Local dev only: the memory/file stores start from the shared "Fynbos &
 * Fire" seed so `npm run dev` serves the same realistic data as the CMS mock.
 * Loaded on demand so production bundles never evaluate it.
 */
async function loadDevSeed() {
  const { cloneSeedCollections } = await import("../../domains/cms-schema/seed/index.js");
  return cloneSeedCollections();
}

const dataStores = new Map<string, CmsDataStore>();
let testDataStore: CmsDataStore | undefined;
let cachedBlobStore: CmsBlobStore | undefined;

export function resolveSiteDataDir(): string {
  const workspace = currentWorkspace()?.key ?? "default";
  const site = currentSite()?.slug ?? MAIN_SITE_SLUG;
  const root = resolveDataDir();
  const workspaceDir = workspace === "default" ? root : path.join(root, "client-workspaces", workspace);
  // Existing data stays where it is when a workspace adds another website.
  return site === MAIN_SITE_SLUG ? workspaceDir : path.join(workspaceDir, "sites", site);
}

export function getDataStore(): CmsDataStore {
  if (workspacesEnabled()) requireWorkspace();
  if (testDataStore) return testDataStore;
  if (sharedCms()) return sharedSiteStore(sharedStore());
  if ((isProduction() || isVercelEnvironment()) && (!workspacesEnabled() || !workspaceEnv("SUPABASE_URL") || !workspaceEnv("SUPABASE_SERVICE_ROLE_KEY"))) {
    throw new Error("Hosted sites require a dedicated database.");
  }

  const key = siteKey();
  const cached = dataStores.get(key);
  if (cached) return cached;

  let store: CmsDataStore;
  if (workspacesEnabled()) {
    if (workspaceEnv("SUPABASE_URL") && workspaceEnv("SUPABASE_SERVICE_ROLE_KEY")) {
      store = new SupabaseDataStore();
    } else {
      store = new FileDataStore({ dir: resolveSiteDataDir(), loadSeed: key === `default/${MAIN_SITE_SLUG}` ? loadDevSeed : undefined });
    }
  } else {
    const backend = resolveBackendName(process.env.CMS_DATA_BACKEND);
    const loadSeed = isProduction() ? undefined : loadDevSeed;
    if (backend === "supabase") {
      store = new SupabaseDataStore();
    } else if (backend === "file") {
      store = new FileDataStore({ dir: resolveDataDir(), loadSeed });
    } else {
      store = new MemoryDataStore(loadSeed);
    }
  }

  dataStores.set(key, store);
  console.info(`[cms] data backend for ${key}: ${store.name}`);
  return store;
}

export function getBlobStore(): CmsBlobStore {
  if (!cachedBlobStore) {
    const backend = workspacesEnabled() || process.env.CMS_STORAGE_BACKEND === "r2" || process.env.R2_ACCOUNT_ID
      ? "r2"
      : resolveBackendName(process.env.CMS_STORAGE_BACKEND);

    if (backend === "r2") {
      cachedBlobStore = new R2BlobStore();
    } else if (backend === "supabase") {
      cachedBlobStore = new SupabaseBlobStore();
      console.info(`[cms] storage backend: ${cachedBlobStore.name}`);
    } else if (backend === "file") {
      const dir = resolveDataDir();
      cachedBlobStore = new FileBlobStore({ dir });
      console.info(`[cms] storage backend: file (dir: ${dir})`);
    } else {
      cachedBlobStore = new MemoryBlobStore();
      console.info(`[cms] storage backend: ${cachedBlobStore.name}`);
    }
  }

  return cachedBlobStore;
}

/**
 * Test seam: pins the data store `getDataStore()` returns, bypassing env
 * resolution entirely. Pass `undefined` to clear the override and force the
 * next `getDataStore()` call to re-resolve from env.
 */
export function setDataStoreForTests(store: CmsDataStore | undefined): void {
  testDataStore = store;
  dataStores.clear();
}

/** Test seam: same as `setDataStoreForTests`, for the blob store. */
export function setBlobStoreForTests(store: CmsBlobStore | undefined): void {
  cachedBlobStore = store;
}
