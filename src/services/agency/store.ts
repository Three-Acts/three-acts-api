import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { conflict, type AgencyDocument } from "../../domains/agency/index.js";

export type StoredAgency = { doc: AgencyDocument; version: number };

/**
 * Holds the one agency document. Every write is a compare-and-swap on
 * `version`, so two requests that read the same version can't both commit:
 * the loser re-reads and re-applies its command (see `service.ts`). That is
 * what makes ownership transfer, the last-admin rule, address uniqueness and
 * the first import safe without per-rule database locks.
 */
export interface AgencyStore {
  readonly kind: "file" | "memory" | "supabase";
  read(): Promise<StoredAgency | null>;
  /**
   * Stores `doc` when the stored version is still `expected` (`null` creates
   * it only if absent). Returns the new version, or `null` when another
   * write got there first.
   */
  write(doc: AgencyDocument, expected: number | null): Promise<number | null>;
}

export class MemoryAgencyStore implements AgencyStore {
  readonly kind = "memory";
  private stored: StoredAgency | null;

  constructor(initial?: AgencyDocument) {
    this.stored = initial ? { doc: structuredClone(initial), version: 1 } : null;
  }

  async read(): Promise<StoredAgency | null> {
    return this.stored && structuredClone(this.stored);
  }

  async write(doc: AgencyDocument, expected: number | null): Promise<number | null> {
    if ((this.stored?.version ?? null) !== expected) return null;
    const version = (expected ?? 0) + 1;
    this.stored = { doc: structuredClone(doc), version };
    return version;
  }
}

/** `<dir>/agency.json`, written atomically and serialized within this process. */
export class FileAgencyStore implements AgencyStore {
  readonly kind = "file";
  private readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.filePath = path.join(dir, "agency.json");
  }

  async read(): Promise<StoredAgency | null> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as { version?: unknown; document?: unknown };
      if (typeof parsed.version !== "number" || !parsed.document || typeof parsed.document !== "object") {
        throw new Error(`${this.filePath} is not an agency document.`);
      }
      return { version: parsed.version, doc: parsed.document as AgencyDocument };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  write(doc: AgencyDocument, expected: number | null): Promise<number | null> {
    const operation = this.queue.then(async () => {
      const current = await this.read();
      if ((current?.version ?? null) !== expected) return null;
      const version = (expected ?? 0) + 1;
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ version, document: doc }, null, 2)}\n`, "utf8");
      await rename(temporary, this.filePath);
      return version;
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }
}

const ROW_ID = "agency";
/** The database answers with the last `schema/shared` file whose checks it has. This API needs 008. */
const SHARED_SCHEMA = 8;

/** The database names the field in `details` when its saved values rule the change out. */
function schemaRefusal({ message, details }: { message: string; details: string | null }) {
  if (message === "Text has paragraphs") {
    return conflict("text_has_paragraphs", `“${details}” has paragraphs in saved items, so it can’t become short text.`);
  }
  if (message === "Field is empty") {
    return conflict("field_is_empty", `“${details}” is empty in some items. Fill it in everywhere before you make it required.`);
  }
  return conflict("schema_in_use", "Empty the collection or clear all draft and live field values before removal.");
}

/** One row in `agency_documents` (see `schema/agency`). */
export class SupabaseAgencyStore implements AgencyStore {
  readonly kind = "supabase";
  private readonly client: SupabaseClient;

  constructor(url: string, serviceRoleKey: string) {
    this.client = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }

  async schemaGuardsInstalled() {
    const { data, error } = await this.client.rpc("source_schema_guard").abortSignal(AbortSignal.timeout(4000));
    return !error && data === SHARED_SCHEMA;
  }

  async read(): Promise<StoredAgency | null> {
    const { data, error } = await this.client.from("agency_documents").select("version, document").eq("id", ROW_ID).abortSignal(AbortSignal.timeout(4000)).maybeSingle();
    if (error) throw new Error(`Agency store read failed: ${error.message}`);
    if (!data) return null;
    return { version: Number(data.version), doc: data.document as AgencyDocument };
  }

  async write(doc: AgencyDocument, expected: number | null): Promise<number | null> {
    if (expected === null) {
      const { error } = await this.client.from("agency_documents").insert({ id: ROW_ID, version: 1, document: doc });
      if (error?.code === "23505") return null;
      if (error) throw new Error(`Agency store write failed: ${error.message}`);
      return 1;
    }
    const version = expected + 1;
    const { data, error } = await this.client
      .from("agency_documents")
      .update({ version, document: doc, updated_at: new Date().toISOString() })
      .eq("id", ROW_ID)
      .eq("version", expected)
      .select("version");
    if (error?.code === "PT409") throw schemaRefusal(error);
    if (error) throw new Error(`Agency store write failed: ${error.message}`);
    return data?.length ? version : null;
  }
}
