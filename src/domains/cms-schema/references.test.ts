import assert from "node:assert/strict";
import { test } from "node:test";
import { newReferences, validateReferences } from "./references.js";
import type { CmsField } from "./types.js";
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
