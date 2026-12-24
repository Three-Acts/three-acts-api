import assert from "node:assert/strict";
import test from "node:test";
import { memberAssignment, memberConfiguration } from "./member-policy.js";

const id = "b1e59373-512f-4cc3-9069-577cf90ea137";
const reader = { id: "reader", label: "Reader", permissions: ["lesson.read"], assignable: true };
const paid = { id: "paid", label: "Paid member", includes: ["reader"], permissions: ["guide.download"] };
const sample = {
  permissions: ["lesson.read", "guide.download"],
  roles: [reader, paid],
  signup: ["reader"],
  resources: [{ key: "guide", permission: "guide.download", ownerId: id, content: { text: "Protected" } }],
  products: { [id]: "paid" },
  plans: { premium: "paid" }
};
const configure = (changes: object = {}) => memberConfiguration({ version: 0, policy: { ...sample, ...changes } });

test("membership configuration composes manual, default, protected and inherited roles", () => {
  const { policy } = configure();
  assert.equal(policy.roles[0].assignable, true);
  assert.equal(policy.roles[1].assignable, false);
  assert.deepEqual(policy.roles[1].includes, ["reader"]);
  assert.deepEqual(policy.resources, sample.resources);
  assert.deepEqual(policy.products, sample.products);
  assert.deepEqual(policy.plans, sample.plans);
  assert.deepEqual(policy.signup, ["reader"]);
});

test("membership configuration refuses ambiguous, cyclical and unknown grants", () => {
  for (const change of [
    { roles: [reader, reader, paid] },
    { roles: [reader, { ...paid, label: "reader" }] },
    { roles: [{ ...reader, includes: ["reader"] }, paid] },
    { roles: [{ ...reader, includes: ["paid"] }, { ...paid, assignable: true }] },
    { roles: [reader, { ...paid, includes: ["missing"] }] },
    { roles: [reader, { ...paid, includes: [] }, { id: "bypass", label: "Bypass", assignable: true, includes: ["paid"] }] },
    { permissions: ["lesson.read"] },
    { signup: ["missing"] }, { products: { [id]: "missing" } },
    { plans: { pro: "missing" } }, { products: { slug: "paid" } },
    { resources: [...sample.resources, ...sample.resources] },
    { resources: [{ key: "content", permission: "missing", content: "secret" }] },
    { resources: [{ key: "content", permission: "lesson.read" }] },
    { resources: [{ ...sample.resources[0], content: { bad: "\0" } }] },
    { resources: [{ ...sample.resources[0], ownerId: "email@example.test" }] },
    { assignments: [] }
  ]) assert.throws(() => configure(change), { code: "invalid_membership" });
});

test("membership edits accept only bounded assignments against the current policy and member", () => {
  const change = { id, roles: ["reader"], suspended: true, version: 1, policyVersion: 2 };
  assert.deepEqual(memberAssignment(change), change);
  for (const patch of [
    { permissions: ["guide.download"] }, { identity: id }, { version: -1 }, { roles: ["reader", "reader"] },
    { policyVersion: undefined }, { suspended: "false" }, { id: "guest@example.test" }, { policy: {} }
  ]) assert.throws(() => memberAssignment({ ...change, ...patch }), { status: 400 });
});
