import assert from "node:assert/strict";
import test from "node:test";
import { memberPermissions, memberRules } from "./member-access.js";

const site = "studio/portal";
const schema = memberRules(["course.read", "sheet.download"]);
const groups = { Learners: ["course.read"], Tutors: ["course.read", "sheet.download"] };

test("a personal exception affects only the named member and site", () => {
  const access = schema.parse({
    groups,
    members: {
      first: { groups: ["Learners", "Tutors"], allow: ["course.read"], deny: ["course.read"] },
      second: { groups: ["Tutors"] },
      third: { allow: ["sheet.download"] }
    }
  });
  const check = (customerId?: string, scope = site) => [...memberPermissions({ site, access }, scope, customerId)];
  assert.deepEqual(check("first"), ["sheet.download"]);
  assert.deepEqual(check("second"), ["course.read", "sheet.download"]);
  assert.deepEqual(check("third"), ["sheet.download"]);
  assert.deepEqual(check("second", "studio/shop"), []);
  for (const id of [undefined, "", "Tutors", "constructor", "missing"]) assert.deepEqual(check(id), []);
});

test("a changed action or group cannot silently invalidate an exception", () => {
  const members = { person: { groups: ["Tutors"], deny: ["sheet.download"] } };
  assert.equal(schema.safeParse({ groups: { Learners: groups.Learners }, members }).success, false);
  assert.equal(memberRules(["course.read"]).safeParse({ groups: { Tutors: groups.Learners }, members }).success, false);
  assert.equal(schema.safeParse({ groups: { Tutors: ["unsupported"] }, members }).success, false);
});
