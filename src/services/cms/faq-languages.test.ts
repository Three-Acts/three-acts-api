import assert from "node:assert/strict";
import test from "node:test";
import { displayLocale, toFaq, toSiteSettings } from "../../contracts/content/index.js";
import { CmsError } from "../../domains/cms-schema/index.js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, getRecord, importRecords, listPublishedRecords, publishQueued, saveRecord, setPublishStatus } from "./service.js";

const fieldError = (field: string) => (error: unknown) =>
  error instanceof CmsError && error.code === "validation" && (error.details as { field?: string }).field === field;

test("site language settings validate full tags, preserve existing locale spelling and order unique FAQ languages", async t => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  for (const [value, tag] of [["zh_Hant_TW", "zh-Hant-TW"], ["zh-Hant-TW", "zh-Hant-TW"], ["en_US", "en-US"], ["en_ZA", "en-ZA"]]) {
    assert.equal(displayLocale(value), tag);
  }
  assert.equal(displayLocale("en__ZA"), undefined);
  assert.equal(displayLocale("zz-ZZ"), undefined);
  await assert.rejects(createRecord("site-settings", { locale: "en__ZA" }), fieldError("locale"));
  await assert.rejects(createRecord("site-settings", { faqLanguages: "zh_Hant_TW, zh-Hant-TW" }), fieldError("faqLanguages"));
  const settings = toSiteSettings(await createRecord("site-settings", { locale: "en_ZA", faqLanguages: "fr,zh_Hant_TW" }));
  assert.equal(settings.locale, "en_ZA");
  assert.deepEqual(settings.faqLanguages, ["fr", "zh-Hant-TW"]);
});

test("a published FAQ never leaks its new working copy or its draft sibling, and can be withdrawn independently", async t => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  const original = await createRecord("faqs", { question: "When?", answer: "Today", topic: "general" });
  const french = { question: "Quand ?", answer: "Aujourd’hui", topic: "general", language: "fr_CA", translationOf: original.id };
  await assert.rejects(createRecord("faqs", { ...french, language: "" }), fieldError("language"));
  await assert.rejects(createRecord("faqs", { ...french, translationOf: "" }), fieldError("translationOf"));
  await assert.rejects(importRecords("faqs", [french, { ...french, language: "fr-CA" }]), fieldError("language"));
  const translated = await createRecord("faqs", french);
  await assert.rejects(createRecord("faqs", { ...french, language: "fr-CA" }), fieldError("language"));
  await assert.rejects(createRecord("faqs", { ...french, translationOf: translated.id }), fieldError("translationOf"));
  const other = await createRecord("faqs", { ...french, language: "de", answer: "Draft only" });
  await assert.rejects(saveRecord("faqs", original.id, { ...original, values: { ...french, translationOf: original.id } }), fieldError("translationOf"));
  const separate = await createRecord("faqs", { question: "Where?", topic: "general" });
  await assert.rejects(saveRecord("faqs", original.id, { ...original, values: { ...french, translationOf: separate.id } }), fieldError("translationOf"));
  await setPublishStatus("faqs", [original.id], "queued_to_publish");
  await publishQueued("faqs");
  await setPublishStatus("faqs", [other.id], "draft");
  const live = async () => (await listPublishedRecords("faqs", {})).records.map(toFaq);
  assert.equal((await live()).length, 1);
  await setPublishStatus("faqs", [translated.id], "queued_to_publish");
  await publishQueued("faqs");
  const saved = await getRecord("faqs", translated.id);
  await saveRecord("faqs", saved.id, { ...saved, publishStatus: "draft", values: { ...saved.values, language: "it", answer: "Secret draft" } });
  await assert.rejects(createRecord("faqs", french), fieldError("language"));
  const publicRows = await live();
  assert.equal(publicRows.length, 2);
  assert.deepEqual(publicRows.find(row => row?.language), { ...french, language: "fr-CA", id: saved.id, sortOrder: 0 });
  await setPublishStatus("faqs", [saved.id], "not_published");
  assert.deepEqual((await live()).map(faq => faq?.id), [original.id]);
});
