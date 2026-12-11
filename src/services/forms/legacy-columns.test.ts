import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { fullSchemaSql, selectCheckConstraintSql } from "../../../scripts/schema/sql.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { SupabaseDataStore } from "../cms/supabase-store.js";

const forms = collectionRegistry.find(({ id }) => id === "form-submissions")!;

test("Supabase accepts built-in submissions and search before the configured forms migration", async () => {
  const requestMethods: string[] = [];
  const timestamp = "2026-12-11T09:30:00.000Z";
  const client = createClient("https://forms-db.invalid", "fixture-only", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const method = init?.method ?? "GET";
      const url = new URL(String(input));
      requestMethods.push(method);
      if (method === "POST") assert.notEqual(JSON.stringify(init?.body).includes("custom_fields"), true);
      if (method === "GET") assert.doesNotMatch(url.searchParams.get("or") ?? "", /custom_fields/);
      return Response.json([{ id: "submission-1", form: "newsletter", created_at: timestamp, updated_at: timestamp }], {
        headers: { "content-range": "0-0/1" }
      });
    } }
  });
  const store = new SupabaseDataStore(() => client);
  const [saved] = await store.insertRecords(forms, [{ publishStatus: "not_published", values: { form: "newsletter", customFields: "" } }]);
  assert.equal(saved.values.customFields, "");
  const searched = await store.listRecords(forms, { search: "subscriber" });
  assert.equal(searched.total, 1);
  assert.deepEqual(requestMethods, ["POST", "GET"]);
});

test("the migration and generated fresh database schema use the same custom form id constraint", async () => {
  const formCheck = selectCheckConstraintSql("form_submissions", "form", ["contact", "newsletter", "inquiry"]);
  const migration = await readFile(new URL("../../../schema/migrations/20261211101000_configured_forms.sql", import.meta.url), "utf8");
  assert.ok(migration.includes(formCheck));
  assert.ok(fullSchemaSql([forms]).includes(formCheck));
});
