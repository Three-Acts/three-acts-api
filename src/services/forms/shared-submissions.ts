import { createClient } from "@supabase/supabase-js";
import { isCustomFormId } from "../../contracts/forms/index.js";
import { CmsError, type CmsCollection, type CmsRecord, type ListRecordsOptions, type PublishStatus } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { requestScope } from "../workspaces.js";
import type { NewRecordRow } from "../cms/store.js";
import { definedFormIds } from "./definitions.js";

/** Enforced by schema/shared/005_forms.sql. */
export const maxSharedSubmissions = 10_000;
const PAGE = 200;

type Receipt = "created" | "duplicate" | "conflict" | "missing";
export type SeenForm = { id: string; count: number; lastAt: string };

/** The database is reachable but schema/shared/005_forms.sql has not been applied. */
export function formsNotInstalled(error: unknown): boolean {
  return error instanceof ApiError && error.code === "forms_not_installed";
}

function unavailable(): never {
  throw new ApiError(503, "forms_unavailable", "Form submissions are temporarily unavailable. Try again in a few minutes.");
}

async function rpc<T>(name: "source_form_submit" | "source_forms", args: object): Promise<T> {
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) unavailable();
  const { workspace, site } = requestScope();
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc(name, { ws: workspace.key, website: site.slug, ...args }).abortSignal(AbortSignal.timeout(8000));
  // Provider details can quote the submission. Only the code leaves this function.
  switch (error?.code) {
    case undefined: break;
    case "PGRST202":
    case "42883":
      throw new ApiError(503, "forms_not_installed", "Forms aren't set up on this server yet. Ask your agency to finish the database setup.");
    case "PT403": throw new ApiError(403, "forbidden", "Site access was revoked.");
    case "PT404": throw new ApiError(404, "not_found", "Site unavailable.");
    case "PT409": throw new CmsError("conflict", "This submission changed. Refresh and try again.");
    case "PT413":
      throw new ApiError(503, "submissions_full", `This website has reached its limit of ${maxSharedSubmissions.toLocaleString("en")} submissions.`);
    default: unavailable();
  }
  if (data == null) unavailable();
  return data;
}

/** Only requireAgencySiteAuth or an authorised agency route can attach the editor. */
function inbox<T>(operation: string, input: object = {}): Promise<T> {
  const { editor } = requestScope();
  if (!editor) throw new ApiError(403, "forbidden", "Sign in to read submissions.");
  return rpc<T>("source_forms", { actor_id: editor.id, session_nonce: editor.sessionVersion ?? null, operation, input });
}

/** Compares a retry with the stored receipt. No stored answer is read. */
export async function sharedReceipt(id: string, receipt: string): Promise<Receipt> {
  return rpc<Receipt>("source_form_submit", { input: { id, receipt } });
}

export const seenSharedForms = () => inbox<SeenForm[]>("seen");
export const sharedUsage = () => inbox<{ records: number; bytes: number; submissions: number }>("usage");

function newRecord(row: NewRecordRow): CmsRecord {
  const now = new Date().toISOString();
  return {
    id: row.id ?? crypto.randomUUID(), publishStatus: row.publishStatus, createdAt: row.createdAt ?? now,
    modifiedAt: now, values: { ...row.values }, liveValues: null
  };
}

const searchable = new Set(["text", "textarea", "slug"]);

/** The submissions of the selected website, in their own table with their own limit. */
export const sharedSubmissions = {
  async list(collection: CmsCollection, options: ListRecordsOptions) {
    const query = {
      search: options.search, publishStatus: options.publishStatus,
      keys: collection.fields.filter(({ type }) => searchable.has(type)).map(({ key }) => key),
      sortKey: options.sort?.key, sortDirection: options.sort?.direction ?? "desc"
    };
    const records: CmsRecord[] = [];
    const start = options.offset ?? 0;
    const wanted = options.limit ?? Infinity;
    for (;;) {
      const page = await inbox<{ records: CmsRecord[]; total: number }>("list", {
        ...query, offset: start + records.length, limit: Math.min(PAGE, wanted - records.length)
      });
      records.push(...page.records);
      if (!page.records.length || records.length >= wanted || start + records.length >= page.total) {
        return { records, total: page.total };
      }
    }
  },
  count(filter?: { publishStatus?: PublishStatus; unread?: true }) {
    return inbox<number>("count", filter);
  },
  async byIds(ids: string[]) {
    return (await inbox<{ records: CmsRecord[] }>("get", { ids })).records;
  },
  async get(id: string) {
    return (await sharedSubmissions.byIds([id]))[0] ?? null;
  },
  async brief(id: string) {
    return (await inbox<{ brief: { name: string; data: string } | null }>("brief", { id })).brief;
  },
  async markRead(id: string) {
    return (await inbox<{ records: CmsRecord[] }>("mark_read", { id })).records[0] ?? null;
  },
  delete(id: string, expected?: string) {
    return inbox<boolean>("delete", { id, expected });
  },
  /** A visitor's submission has no actor. A signed-in administrator restores a backup. */
  async insert(rows: NewRecordRow[]) {
    const records = rows.map(newRecord);
    if (requestScope().editor) {
      try {
        await inbox<number>("import", { rows: records });
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== "submissions_full") throw error;
        throw new CmsError("validation", `${error.message} Export and delete older submissions before importing.`);
      }
      return records;
    }
    if (rows.length !== 1) throw new CmsError("validation", "Send one submission at a time.");
    const [record] = records;
    const { form, submissionId } = record.values;
    const defined = definedFormIds();
    const result = await rpc<Receipt>("source_form_submit", { input: {
      id: record.id, receipt: submissionId, record, brief: rows[0].briefData, defined,
      undefined: isCustomFormId(form) && !defined.includes(form)
    } });
    if (result !== "created") throw new CmsError("conflict", "This submission was already received.");
    return records;
  }
};
