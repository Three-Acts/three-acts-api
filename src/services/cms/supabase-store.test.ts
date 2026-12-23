import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { collectionRegistry, type CmsRecord } from "../../domains/cms-schema/index.js";
import { SupabaseDataStore } from "./supabase-store.js";
import { translateShopRequest } from "../shop/shared-shop.js";
import { fullSchemaSql, snapshotSupportSql } from "../../../scripts/schema/sql.js";
import { diffSnapshots, snapshotOf } from "../../../scripts/schema/diff.js";

const collection = collectionRegistry.find((item) => item.id === "articles")!;
const timestamp = "2026-11-06T10:00:00.000Z";
const live = { title: "Live title", slug: "live-title", body: "Live paragraph", featured: false };

function fixture() {
  let row: Record<string, unknown> = {
    id: "article-1", publish_status: "published", created_at: timestamp, updated_at: timestamp,
    title: live.title, slug: live.slug, body: live.body, featured: false, published_data: { ...live }
  };
  const requests: Array<{ url: URL; method: string; body?: Record<string, unknown> }> = [];
  let rejectWrite = false;
  const client = createClient("https://cms-provider.invalid", "local-test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      requests.push({ url, method, body });
      if (url.pathname.includes("/rpc/")) return new Response("1", { headers: { "content-type": "application/json" } });
      if (method === "PATCH") {
        if (rejectWrite || url.searchParams.get("updated_at") !== `eq.${row.updated_at}` && url.searchParams.has("updated_at")) {
          return new Response("[]", { headers: { "content-type": "application/json" } });
        }
        row = { ...row, ...body, updated_at: "2026-11-06T10:01:00.000Z" };
      }
      const single = new Headers(init?.headers).get("accept")?.includes("object");
      return new Response(JSON.stringify(single ? row : [row]), { headers: { "content-type": "application/json", "content-range": "0-0/1" } });
    } }
  });
  return { store: new SupabaseDataStore(() => client), requests, row: () => row, rejectWrites: () => { rejectWrite = true; } };
}

function workingRecord(record: CmsRecord, patch: Record<string, unknown>): CmsRecord {
  return { ...record, values: { ...record.values, ...patch } as CmsRecord["values"] };
}

test("Supabase saves draft changes while preserving the live snapshot and optimistic guard", async () => {
  const { store, requests, row } = fixture();
  const original = await store.getRecord(collection, "article-1");
  assert.ok(original);
  const saved = await store.updateRecord(collection, workingRecord(original, { title: "Private title", publishedAt: "" }), original.modifiedAt);
  assert.ok(saved && saved !== "conflict");
  assert.equal(saved.publishStatus, "draft");
  assert.equal(saved.values.title, "Private title");
  assert.equal(saved.liveValues?.title, "Live title");
  assert.equal(row().publish_status, "draft");
  assert.equal(row().published_at, null);
  assert.equal(saved.values.publishedAt, "");
  assert.equal(requests.find((request) => request.method === "PATCH")?.url.searchParams.get("updated_at"), `eq.${timestamp}`);
});

test("acknowledging an enquiry writes only its unread flag and leaves legacy null permission unconfirmed", async () => {
  const { store, requests, row } = fixture();
  const forms = collectionRegistry.find(({ id }) => id === "form-submissions")!;
  Object.assign(row(), { form: "custom-retired", custom_fields: "saved snapshot", unread: "yes", consent: null });
  const result = await store.markSubmissionRead(forms, "article-1");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { unread: "" });
  assert.equal(requests[0].url.searchParams.get("unread"), "eq.yes");
  assert.equal(requests[0].url.searchParams.get("id"), "eq.article-1");
  assert.ok(!requests[0].url.searchParams.get("select")?.includes("brief_data"));
  assert.equal(result?.values.customFields, "saved snapshot");
  assert.equal(result?.values.consent, null);
  assert.equal(result?.values.unread, "");
});

for (const { id, key, column, base, migration } of [
  { id: "site-settings", key: "allowStagingIndexing", column: "allow_staging_indexing", base: { siteName: "Example" }, migration: /staging indexing migration/ },
  { id: "page-settings", key: "noindex", column: "noindex", base: { pageName: "About", pagePath: "/about" }, migration: /page noindex migration/ }
]) test(`${id} work before the ${key} migration, and turning it on names the migration`, async () => {
  const settings = collectionRegistry.find((item) => item.id === id)!;
  const writes: Record<string, unknown>[] = [];
  let row: Record<string, unknown> = {
    id: "settings-1", publish_status: "published", created_at: timestamp, updated_at: timestamp, published_data: base
  };
  const client = createClient("https://cms-provider.invalid", "local-test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (_input, init) => {
      const headers = { "content-type": "application/json" };
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body) {
        const written = Array.isArray(body) ? body[0] : body;
        if (column in written && !(column in row)) {
          return new Response(JSON.stringify({ code: "PGRST204", message: `Could not find the '${column}' column in the schema cache` }), { status: 400, headers });
        }
        writes.push(written);
        row = { ...row, ...written };
      }
      const single = new Headers(init?.headers).get("accept")?.includes("object");
      return new Response(JSON.stringify(single ? row : [row]), { headers });
    } }
  });
  const store = new SupabaseDataStore(() => client);
  const values = { ...base, [key]: false };
  await store.insertRecords(settings, [{ publishStatus: "published", values }]);
  const record = (await store.getRecord(settings, "settings-1"))!;
  assert.equal(record.values[key], false);
  await store.updateRecord(settings, workingRecord(record, { schemaMarkup: "{}" }));
  assert.equal(writes.length, 2);
  assert.ok(writes.every((write) => !(column in write)));
  await assert.rejects(store.updateRecord(settings, workingRecord(record, { [key]: true })), { code: "validation", message: migration });
  row = { ...row, [column]: true };
  await store.updateRecord(settings, workingRecord(record, { [key]: false }));
  assert.equal(row[column], false);
});

test("Supabase operational patches reach the snapshot without promoting editorial changes", async () => {
  const { store } = fixture();
  const original = await store.getRecord(collection, "article-1");
  assert.ok(original);
  const saved = await store.updateRecord(collection, workingRecord(original, { title: "Private title", featured: true }), undefined, { liveValuesPatch: { featured: true } });
  assert.ok(saved && saved !== "conflict");
  assert.equal(saved.publishStatus, "draft");
  assert.equal(saved.liveValues?.title, "Live title");
  assert.equal(saved.liveValues?.featured, true);
});

test("Supabase public queries search and sort snapshots, never working values", async () => {
  const { store, requests } = fixture();
  const original = await store.getRecord(collection, "article-1");
  assert.ok(original);
  await store.updateRecord(collection, workingRecord(original, { title: "Private title" }));
  const result = await store.listLiveRecords(collection, { search: "live", sort: { key: "title", direction: "asc" }, limit: 10 });
  assert.equal(result.records[0].values.title, "Live title");
  assert.equal(result.records[0].liveValues, undefined);
  const query = requests.at(-1)!.url.searchParams;
  assert.equal(query.get("published_data"), "not.is.null");
  assert.match(query.get("or") ?? "", /published_data->>title/);
  assert.equal(query.get("order"), "published_data->title.asc,id.asc");
});

test("Supabase article publication time is independent of working dates and private metadata stays internal", async () => {
  const { store, requests, row } = fixture();
  const original = await store.getRecord(collection, "article-1");
  assert.ok(original);
  assert.equal(requests.at(-1)?.url.searchParams.get("select"), "*");
  const saved = await store.updateRecord(collection, workingRecord(original, { title: "Private title" }));
  assert.ok(saved && saved !== "conflict");
  assert.notEqual(saved.modifiedAt, timestamp);
  assert.ok(!Object.hasOwn(requests.at(-1)!.body!, "published_data"));
  row().cms_article_publication_times = { modified_at: timestamp };
  const result = await store.listLiveRecords(collection, { sort: { key: "modifiedAt", direction: "desc" } });
  assert.equal(result.records[0].modifiedAt, timestamp);
  assert.equal(result.records[0].values.title, live.title);
  assert.ok(!JSON.stringify(result.records[0]).includes("cms_article_publication_times"));
  const query = requests.at(-1)!.url.searchParams;
  assert.equal(query.get("select"), "*,cms_article_publication_times(modified_at)");
  assert.equal(query.get("order"), "cms_article_publication_times(modified_at).desc,id.asc");
});

test("Supabase stale writes return conflict without changing the snapshot", async () => {
  const { store, row, rejectWrites } = fixture();
  const original = await store.getRecord(collection, "article-1");
  assert.ok(original);
  rejectWrites();
  const saved = await store.updateRecord(collection, workingRecord(original, { title: "stale" }));
  assert.equal(saved, "conflict");
  assert.equal((row().published_data as Record<string, unknown>).title, "Live title");
});

test("Supabase publication uses the atomic RPC and explicit unpublish clears snapshot", async () => {
  const { store, requests, row } = fixture();
  assert.equal(await store.publishQueued(collection), 1);
  assert.equal(requests.at(-1)?.url.pathname, "/rest/v1/rpc/cms_publish_articles");
  await store.setPublishStatus(collection, ["article-1"], "draft");
  assert.equal((row().published_data as Record<string, unknown>).title, "Live title");
  await store.setPublishStatus(collection, ["article-1"], "not_published");
  assert.equal(row().published_data, null);
});

test("schema generates additive snapshot columns, safe backfill and restricted invoker publication", () => {
  const sql = fullSchemaSql([collection]);
  assert.match(sql, /"published_data" jsonb/);
  assert.match(sql, /where "publish_status" = 'published' and "published_data" is null/);
  assert.match(sql, /security invoker set search_path = ''/);
  assert.match(sql, /revoke all on function public\."cms_publish_articles"\(\) from public/);
  assert.match(sql, /grant execute on function public\."cms_publish_articles"\(\) to service_role/);
  const before = snapshotOf([collection], timestamp);
  delete before.tables.articles.columns.published_data;
  const diff = diffSnapshots(before, snapshotOf([collection], timestamp));
  assert.match(diff.sql, /add column if not exists "published_data" jsonb/);
  assert.match(diff.sql, /create or replace function public\."cms_publish_articles"/);
  assert.equal(diffSnapshots(snapshotOf([collection], timestamp), snapshotOf([collection], timestamp)).hasChanges, false);
  const large = snapshotSupportSql("large", "status", "live", Array.from({ length: 120 }, (_, index) => ({ key: `field${index}`, column: `column${index}` })));
  assert.equal((large.match(/jsonb_build_object/g) ?? []).length, 12); // backfill and promotion each chunk their arguments
});


test("Supabase no-limit queries read beyond server response caps with stable page order", async () => {
  const offsets: number[] = [];
  const rows = Array.from({ length: 1003 }, (_, index) => ({
    id: `article-${index}`, publish_status: "queued_to_publish", created_at: timestamp, updated_at: timestamp,
    title: index === 1002 ? "" : `Item ${index}`, published_data: { title: `Live ${index}` }
  }));
  const client = createClient("https://cms-provider.invalid", "local-test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      offsets.push(offset);
      assert.equal(url.searchParams.get("order"), url.searchParams.has("published_data")
        ? "created_at.desc,id.asc"
        : "updated_at.desc,id.asc");
      // Simulate a server capped below the adapter's requested page size.
      return new Response(JSON.stringify(rows.slice(offset, offset + Math.min(200, Number(url.searchParams.get("limit"))))), {
        headers: { "content-type": "application/json", "content-range": `${offset}-${Math.min(offset + 199, 1002)}/1003` }
      });
    } }
  });
  const store = new SupabaseDataStore(() => client);
  const queued = await store.listRecords(collection, { publishStatus: "queued_to_publish" });
  assert.equal(queued.total, 1003);
  assert.equal(queued.records.length, 1003);
  assert.equal(queued.records.at(-1)?.values.title, "");
  assert.deepEqual(offsets, [0, 200, 400, 600, 800, 1000]);
  offsets.length = 0;
  const liveRecords = await store.listLiveRecords(collection, {});
  assert.equal(liveRecords.records.length, 1003);
  assert.equal(liveRecords.records.at(-1)?.values.title, "Live 1002");
});

test("search text reaches PostgREST as one quoted value per field, and shared shops read it the same way", async () => {
  const { store, requests } = fixture();
  const search = 'Tea (50%), "a_b" \\ .x:y';
  await store.listRecords(collection, { search, limit: 1 });
  const url = requests[0].url;
  const filter = url.searchParams.get("or")!;
  assert.match(filter, /^\(.*\)$/s);

  // PostgREST's grammar: a quoted value ends at an unescaped quote, then a comma or the end.
  const items = [...filter.slice(1, -1).matchAll(/([^,()."]+)\.ilike\."((?:\\.|[^"\\])*)"(?:,|$)/gs)];
  assert.equal(items.map(([text]) => text).join(""), filter.slice(1, -1), "nothing falls outside the quoted values");
  assert.ok(items.length > 1);
  const pattern = '%Tea (50\\%), "a\\_b" \\\\ .x:y%';
  for (const [, , quoted] of items) assert.equal(quoted.replace(/\\(.)/gs, "$1"), pattern);

  const call = translateShopRequest("GET", url, new Headers(), undefined);
  const where = call.input.where as Array<{ or: Array<{ value: string }> }>;
  assert.deepEqual(where[0].or.map(({ value }) => value), items.map(() => pattern));
});

test("an ID that no record can have reads as not found, not as a server error", async () => {
  const store = (code: string) => new SupabaseDataStore(() => createClient("https://cms-provider.invalid", "local-test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async () => new Response(JSON.stringify({ code, message: "refused", details: null, hint: null }), { status: 400, headers: { "content-type": "application/json" } }) }
  }));
  assert.equal(await store("22P02").getRecord(collection, "Alpha"), null);
  assert.equal(await store("22P02").deleteRecord(collection, "Alpha"), false);
  await assert.rejects(store("42P01").getRecord(collection, "Alpha"), { code: "42P01" });
  await assert.rejects(store("42P01").deleteRecord(collection, "Alpha"), { code: "42P01" });
});

test("a delete the database can't check says what to publish first", async () => {
  const store = new SupabaseDataStore(() => createClient("https://cms-provider.invalid", "local-test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (_, init) => init?.method === "DELETE"
      ? new Response(JSON.stringify({ code: "22P02", message: "invalid input syntax for type json", details: null, hint: null }), { status: 400, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ id: "a", publish_status: "draft", created_at: timestamp, updated_at: timestamp }), { headers: { "content-type": "application/json" } }) }
  }));
  await assert.rejects(store.deleteRecord(collection, "a"), { code: "conflict", message: /Publish the items that use that field again, then delete this one/ });
});
