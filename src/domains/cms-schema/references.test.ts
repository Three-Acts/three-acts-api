import assert from "node:assert/strict";
import { test } from "node:test";
import { assertTypedDeleteAllowed, newReferences, typedReferenceDetails, validateReferences } from "./references.js";
import type { CmsCollection, CmsField, CmsRecord } from "./types.js";
import { requireLoadableImages } from "./validation.js";

const course = (key: string, cardinality: "single" | "multiple" = "single") =>
  ({ key, label: key, type: "reference", collectionId: "courses", cardinality }) as CmsField;
const chosen = (...args: Parameters<typeof newReferences>) => newReferences(...args).map(({ path, value }) => [path, value]);

test("a reference is excused only in the field where the live copy has it", () => {
  const fields = [course("main"), course("related", "multiple")];
  const live = { main: "a", related: JSON.stringify(["b"]) };
  assert.deepEqual(chosen(fields, { main: "a", related: JSON.stringify(["b"]) }, live), []);
  assert.deepEqual(chosen(fields, { main: "b", related: JSON.stringify(["a", "b"]) }, live), [["main", "b"], ["related", "a"]]);
});

test("a live copy stored before its field changed shape never blocks a save", async () => {
  const fields = [course("related", "multiple"), course("main")];
  // "related" was a single reference when the live copy was stored.
  const live = { related: "a", main: "m" };
  const values = { related: JSON.stringify(["a"]), main: "m" };
  assert.deepEqual(chosen(fields, values, live), [["related", "a"]], "it excuses nothing, and the other field still counts");
  await validateReferences(fields, values, async () => true, live);
  // What is being saved now is still read strictly.
  assert.throws(() => newReferences(fields, { ...values, related: "a" }, live), /valid JSON/);

  const image = { key: "photos", label: "Photos", type: "image", cardinality: "multiple" } as CmsField;
  requireLoadableImages(image, JSON.stringify(["/a.webp"]), "/a.webp");
  assert.throws(() => requireLoadableImages(image, JSON.stringify(["a.webp"]), "a.webp"), /Photos needs an uploaded image/);
});

test("a live copy in an old shape still counts as a use, and blocks no other delete", async () => {
  const [used, unused] = [crypto.randomUUID(), crypto.randomUUID()];
  const block = { key: "blocks", label: "Blocks", type: "object", cardinality: "multiple", fields: [course("course")] } as CmsField;
  const shapes: Array<[CmsField, string, string]> = [
    // The field now, the working value in that shape, and the live copy from before.
    [course("rel", "multiple"), "[]", used],
    [course("rel"), "", JSON.stringify([used])],
    [block, "[]", used],
    [block, "[]", JSON.stringify([used])]
  ];
  for (const [field, working, live] of shapes) {
    const lessons = { id: "lessons", label: "Lessons", titleField: "title", fields: [field] } as unknown as CmsCollection;
    const record = { id: "l1", values: { title: "Lesson", [field.key]: working }, liveValues: { title: "Lesson", [field.key]: live } } as unknown as CmsRecord;
    const [use, ...others] = typedReferenceDetails(lessons, [record], "courses", new Set([used, unused]));
    assert.deepEqual([use.targetId, use.live, use.working, others.length], [used, true, false, 0], live);
    await assertTypedDeleteAllowed([lessons], "courses", unused, () => [record]);
    await assert.rejects(assertTypedDeleteAllowed([lessons], "courses", used, () => [record]), /Used by “Lesson” in/);
  }
});
