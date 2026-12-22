import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CmsError, type CmsRecord } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "./memory-store.js";
import { FileDataStore } from "./file-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, deleteRecord, findRecords, getRecord, importRecords, publishQueued, saveRecord, setPublishStatus } from "./service.js";

const forms = "form-submissions";
const reply = {
  submittedBy: "Reader", email: "reader@example.test", form: "contact", phone: "+27 011 23",
  message: "'=Hello\r\n +27", submittedAt: "2025-01-04T05:06:07.000Z", consent: null
};

test("a committed batch survives a lost reply, overlapping retries, size and mapping changes", async (t) => {
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const restore = { id: randomUUID(), count: 2 };
  const check = () => importRecords(forms, [], { restore: { ...restore, checkOnly: true } });
  const rows = [reply, reply];
  assert.deepEqual(await check(), []);
  const [a, b] = await Promise.all([importRecords(forms, rows, { restore }), importRecords(forms, rows, { restore })]);
  assert.deepEqual(a, b);
  assert.deepEqual(await check(), a);
  assert.notEqual(a[0].id, a[1].id);
  assert.notEqual(a[0].values.submissionId, a[1].values.submissionId);
  assert.equal(a[0].values.phone, reply.phone);
  assert.equal(a[0].values.message, reply.message);
  assert.equal(a[0].values.consent, null);
  await assert.rejects(importRecords(forms, [reply, { ...reply, form: "newsletter" }], { restore }), { code: "conflict" });
  await assert.rejects(importRecords(forms, [reply], { restore: { ...restore, count: 1 } }), { code: "conflict" });
  await assert.rejects(importRecords(forms, [], { restore: { id: "", count: 2, checkOnly: true } }), { code: "validation" });
  await assert.rejects(importRecords("clients", [], { restore: { ...restore, checkOnly: true } }), { code: "validation" });
  assert.equal((await findRecords(forms, () => true)).length, 2);
  const repeated = await importRecords(forms, rows, { restore: { ...restore, id: randomUUID() } });
  assert.notEqual(repeated[0].id, a[0].id);
  await deleteRecord(forms, a[0].id);
  assert.equal((await check()).length, 1);
  await assert.rejects(importRecords(forms, rows, { restore }), { code: "conflict" });
});

test("restore identity survives a fresh file store and never depends on an in-memory cache", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cms-restore-"));
  t.after(async () => {
    setDataStoreForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  });
  const restore = { id: randomUUID(), count: 1 };
  setDataStoreForTests(new FileDataStore({ dir }));
  const [original] = await importRecords(forms, [reply], { restore });
  setDataStoreForTests(new FileDataStore({ dir }));
  const [replay] = await importRecords(forms, [reply], { restore });
  assert.equal(original.id, replay.id);
  assert.equal(original.values.submissionId, replay.values.submissionId);
  assert.equal((await findRecords(forms, () => true)).length, 1);
});

test("a database reply lost just after insert resolves to the original result", async (t) => {
  const store = new MemoryDataStore();
  const insert = store.insertRecords.bind(store);
  store.insertRecords = async (...args) => { await insert(...args); throw new Error("lost response"); };
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const restore = { id: randomUUID(), count: 1 };
  const result = await importRecords(forms, [reply], { restore });
  assert.deepEqual(await findRecords(forms, () => true), result);
});

for (const backend of ["memory", "file"]) {
  test(`${backend}: creating, importing and changing references cannot race a client deletion`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "cms-reference-"));
    t.after(async () => {
      setDataStoreForTests(undefined);
      await rm(dir, { recursive: true, force: true });
    });
    setDataStoreForTests(backend === "file" ? new FileDataStore({ dir }) : new MemoryDataStore());
    for (const operation of ["create", "import", "save"]) {
      const client = await createRecord("clients", { name: "Client" });
      const values = { title: "Work", slug: operation, client: client.id };
      const current = operation === "save" ? await createRecord("case-studies", { title: "Earlier" }) : null;
      const [write, deletion] = await Promise.allSettled([
        current ? saveRecord("case-studies", current.id, { ...current, values })
          : operation === "import" ? importRecords("case-studies", [values]).then(([record]) => record)
            : createRecord("case-studies", values),
        deleteRecord("clients", client.id)
      ]);
      assert.notEqual(write.status, deletion.status, operation);
      if (write.status === "fulfilled") {
        const record = write.value;
        await saveRecord("case-studies", record.id, { ...record, values: { ...record.values, title: "Revised" } });
        await deleteRecord("case-studies", record.id);
        await deleteRecord("clients", client.id);
      } else {
        assert.match(write.reason.message, /referenced record is missing/);
        assert.deepEqual(await findRecords("case-studies", (row) => row.values.client === client.id), []);
      }
    }
  });
}

test("both client and services wait for reassignment and publication of live links", async (t) => {
  setDataStoreForTests(new MemoryDataStore(cloneSeedCollections));
  t.after(() => setDataStoreForTests(undefined));
  const client = await createRecord("clients", { name: "Temporary client" });
  const service = await createRecord("services", { name: "Temporary service" });
  const original = cloneSeedCollections()["case-studies"][0];
  const project = await createRecord("case-studies", {
    ...original.values, slug: "temporary-case", client: client.id, services: JSON.stringify(["service-film", service.id])
  });
  const blocked = async (live: boolean) => {
    for (const [collection, target, field] of [["clients", client.id, "client"], ["services", service.id, "services"]]) {
      await assert.rejects(deleteRecord(collection, target), (error: unknown) => {
        assert.ok(error instanceof CmsError);
        const { references } = error.details as { references: Array<{ id: string; field: string; live: boolean; working: boolean }> };
        assert.deepEqual(references.map((use) => [use.id, use.field, use.live, use.working]), [[project.id, field, live, !live]]);
        if (live) assert.match(error.message, /publish/);
        return true;
      });
    }
  };
  await blocked(false);
  // A case study can only link to records already live or in the same review.
  await setPublishStatus("clients", [client.id], "queued_to_publish");
  await setPublishStatus("services", [service.id], "queued_to_publish");
  await publishQueued("clients");
  await publishQueued("services");
  const publish = async () => {
    await setPublishStatus("case-studies", [project.id], "queued_to_publish");
    await publishQueued("case-studies");
  };
  await publish();
  const current: CmsRecord = await getRecord("case-studies", project.id);
  await saveRecord("case-studies", project.id, { ...current, publishStatus: "draft", values: {
    ...current.values, client: original.values.client, services: original.values.services
  } });
  await blocked(true);
  await publish();
  await deleteRecord("clients", client.id);
  await deleteRecord("services", service.id);
});
