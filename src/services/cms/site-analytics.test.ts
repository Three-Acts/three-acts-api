import assert from "node:assert/strict";
import test from "node:test";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { listPublishedRecords, publishQueued, saveRecord } from "./service.js";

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
  for (const key of ["analyticsProvider", "analyticsId", "analyticsConsent", "analyticsPaused"]) {
    assert.equal(Object.hasOwn(publicSettings.values, key), false);
    assert.equal(Object.hasOwn(publicSettings.liveValues ?? {}, key), false);
  }
  assert.equal(publicSettings.values.siteName, existing.values.siteName);

  const saved = await saveRecord("site-settings", existing.id, {
    ...existing,
    publishStatus: "draft",
    values: { ...existing.values, analyticsPaused: true, analyticsProvider: "none", defaultMetaDescription: "New SEO description" }
  });
  assert.equal(saved.values.defaultMetaDescription, "New SEO description");
  assert.equal(saved.values.analyticsProvider, existing.values.analyticsProvider);
  assert.equal(saved.values.analyticsPaused, false);
  assert.equal(saved.values.analyticsId, existing.values.analyticsId);

  process.env.PLATFORM_FEATURES = "forms,analytics";
  const enabled = await fetchSettings();
  assert.equal(enabled.values.analyticsId, existing.values.analyticsId);
});

test("only published site controls affect analytics and discovery on the website", async (context) => {
  const configured = process.env.PLATFORM_FEATURES;
  process.env.PLATFORM_FEATURES = "analytics";
  setDataStoreForTests(new MemoryDataStore(cloneSeedCollections));
  context.after(() => {
    setDataStoreForTests(undefined);
    if (configured === undefined) delete process.env.PLATFORM_FEATURES;
    else process.env.PLATFORM_FEATURES = configured;
  });
  const read = async () => (await listPublishedRecords("site-settings", {})).records[0]!;
  const existing = await read();
  const paused = await saveRecord("site-settings", existing.id, {
    ...existing, publishStatus: "queued_to_publish",
    values: { ...existing.values, analyticsPaused: true, blockAiSearch: true, blockAiTraining: true, hideLlmsTxt: true }
  });
  assert.equal((await read()).values.analyticsId, existing.values.analyticsId);
  assert.equal((await read()).values.blockAiSearch, false);
  await publishQueued("site-settings");
  const off = await read();
  assert.equal(off.values.analyticsId, undefined);
  assert.equal(off.liveValues?.analyticsProvider, undefined);
  assert.equal(off.values.blockAiSearch, true);
  assert.equal(off.values.blockAiTraining, true);
  assert.equal(off.values.hideLlmsTxt, true);
  await saveRecord("site-settings", existing.id, {
    ...paused, publishStatus: "queued_to_publish", values: { ...paused.values, analyticsPaused: false }
  });
  await publishQueued("site-settings");
  assert.equal((await read()).values.analyticsId, existing.values.analyticsId);
});
