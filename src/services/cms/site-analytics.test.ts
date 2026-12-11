import assert from "node:assert/strict";
import test from "node:test";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { listPublishedRecords, saveRecord } from "./service.js";

test("explicitly disabling analytics hides its public settings and preserves configuration on SEO saves", async (context) => {
  const configured = process.env.PLATFORM_FEATURES;
  setDataStoreForTests(new MemoryDataStore(cloneSeedCollections));
  context.after(() => {
    setDataStoreForTests(undefined);
    if (configured === undefined) delete process.env.PLATFORM_FEATURES;
    else process.env.PLATFORM_FEATURES = configured;
  });

  const fetchSettings = async () => {
    const { records } = await listPublishedRecords("site-settings", {});
    assert.ok(records[0]);
    return records[0];
  };
  delete process.env.PLATFORM_FEATURES;
  const existing = await fetchSettings();
  assert.equal(existing.values.analyticsProvider, "ga4");
  assert.ok(existing.values.analyticsId);

  process.env.PLATFORM_FEATURES = "forms";
  const publicSettings = await fetchSettings();
  for (const key of ["analyticsProvider", "analyticsId", "analyticsConsent"]) {
    assert.equal(Object.hasOwn(publicSettings.values, key), false);
    assert.equal(Object.hasOwn(publicSettings.liveValues ?? {}, key), false);
  }
  assert.equal(publicSettings.values.siteName, existing.values.siteName);

  const saved = await saveRecord("site-settings", existing.id, {
    ...existing,
    publishStatus: "draft",
    values: { ...existing.values, analyticsProvider: "none", defaultMetaDescription: "New SEO description" }
  });
  assert.equal(saved.values.defaultMetaDescription, "New SEO description");
  assert.equal(saved.values.analyticsProvider, existing.values.analyticsProvider);
  assert.equal(saved.values.analyticsId, existing.values.analyticsId);

  process.env.PLATFORM_FEATURES = "forms,analytics";
  const enabled = await fetchSettings();
  assert.equal(enabled.values.analyticsId, existing.values.analyticsId);
});
