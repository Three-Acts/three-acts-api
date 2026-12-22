/**
 * Pure SQL-generation helpers for the CMS registry (`@three-acts/cms-schema`).
 * No console output here — `print-schema.ts` and `diff-schema.ts` are the
 * only things allowed to print. Kept dependency-free (no SQL-builder libs).
 *
 * Naming is deterministic everywhere (constraint/index names derive only
 * from table + column names) so statements can be dropped and recreated
 * idempotently, and so a from-scratch full schema and a snapshot diff can
 * emit byte-identical constraint SQL for the same collection.
 */
import { createHash } from "node:crypto";
import { collectionRegistry, columnsForCollection, columnForField, hasPublishWorkflow, isUniqueField, publishStatuses, systemColumnsFor, type CmsCollection, type CmsField } from "../../src/domains/cms-schema/index.js";
import { customFormIdMaxLength, customFormIdPattern } from "../../src/contracts/forms/models.js";

export function sqlColumnType(field: CmsField): string {
  if (field.cardinality === "multiple") return "text";
  if (field.storageType) return field.storageType;
  switch (field.type) {
    case "number":
      return "numeric";
    case "boolean":
      return "boolean";
    case "datetime":
      return "timestamptz";
    // text/textarea/slug/select/asset/image/image-gallery/video/file/link/readonly all store plain text.
    default:
      return "text";
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Single-quoted SQL string literal, escaping embedded quotes (' -> ''). */
export function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * System-column roles in declaration order. The first four are universal;
 * liveValues is emitted only for editorial collections. Custom mappings
 * still come from systemColumnsFor so the adapter and DDL stay aligned.
 */
export const systemColumnOrder = ["id", "publishStatus", "createdAt", "modifiedAt", "liveValues"] as const;
export type SystemColumnRole = (typeof systemColumnOrder)[number];

/** Column definition line (ident + type + constraints) for a system column, by role. */
export function systemColumnLine(role: SystemColumnRole, columnName: string): string {
  const col = quoteIdent(columnName);
  switch (role) {
    case "id":
      return `${col} uuid primary key default gen_random_uuid()`;
    case "publishStatus":
      return `${col} text not null default 'not_published'`;
    case "liveValues":
      return `${col} jsonb`;
    case "createdAt":
    case "modifiedAt":
      return `${col} timestamptz not null default now()`;
  }
}

/** Column definition line (ident + type, no default/not null) for a regular field. */
export function fieldColumnLine(collection: CmsCollection, field: CmsField): string {
  return `${quoteIdent(columnForField(collection, field))} ${sqlColumnType(field)}`;
}

export function renderCreateTableSql(tableName: string, columnLines: readonly string[], commentLabel?: string): string {
  const table = quoteIdent(tableName);
  const header = commentLabel ? `-- ${commentLabel}\n` : "";
  return `${header}create table if not exists ${table} (\n${columnLines.map((line) => `  ${line}`).join(",\n")}\n);`;
}

export function createTableSql(collection: CmsCollection): string {
  const sys = systemColumnsFor(collection);
  // Throws on a column-name collision (e.g. a field keyed "updatedAt" mapping
  // onto the "updated_at" system column) so the registry gets fixed instead
  // of emitting an invalid CREATE TABLE or silently replacing a system column.
  columnsForCollection(collection);

  const columnLines = [
    ...systemColumnOrder.filter((role) => role !== "liveValues" || hasPublishWorkflow(collection)).map((role) => systemColumnLine(role, sys[role])),
    ...collection.fields.map((field) => fieldColumnLine(collection, field))
  ];
  return renderCreateTableSql(collection.tableName, columnLines, `${collection.label} (${collection.id})`);
}

// --- Constraints -----------------------------------------------------------

/** PostgreSQL silently cuts longer names, which could make two columns share one constraint. */
const MAX_IDENTIFIER = 63;

export function selectCheckConstraintName(tableName: string, column: string): string {
  const name = `${tableName}_${column}_check`;
  if (name.length <= MAX_IDENTIFIER) return name;
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return `${name.slice(0, MAX_IDENTIFIER - 19)}_${digest}_check`;
}

export function publishStatusCheckConstraintName(tableName: string): string {
  return `${tableName}_publish_status_check`;
}

export function uniqueIndexName(tableName: string, column: string): string {
  return `${tableName}_${column}_key`;
}

/**
 * Drop + recreate the check constraint that limits a select column to its
 * configured option values (or `''`/`null`, since drafts may be empty).
 * Values are compared exactly against `option.value`.
 */
export function selectCheckConstraintSql(tableName: string, column: string, optionValues: readonly string[]): string {
  const name = selectCheckConstraintName(tableName, column);
  const table = quoteIdent(tableName);
  const col = quoteIdent(column);
  const dropLine = `alter table ${table} drop constraint if exists ${quoteIdent(name)};`;
  if (optionValues.length === 0) {
    // No options configured: nothing valid to check against `in (...)`.
    return dropLine;
  }
  const values = optionValues.map(sqlStringLiteral).join(", ");
  const configuredFormIds = tableName === "form_submissions" && column === "form"
    ? ` or (length(${col}) <= ${customFormIdMaxLength} and ${col} ~ ${sqlStringLiteral(customFormIdPattern)})`
    : "";
  const addLine = `alter table ${table} add constraint ${quoteIdent(name)} check (${col} is null or ${col} = '' or ${col} in (${values})${configuredFormIds});`;
  return [dropLine, addLine].join("\n");
}

/** Drop + recreate the check constraint on the publish-status system column. */
export function publishStatusCheckSql(tableName: string, column: string, statuses: readonly string[]): string {
  const name = publishStatusCheckConstraintName(tableName);
  const table = quoteIdent(tableName);
  const col = quoteIdent(column);
  const dropLine = `alter table ${table} drop constraint if exists ${quoteIdent(name)};`;
  const values = statuses.map(sqlStringLiteral).join(", ");
  const addLine = `alter table ${table} add constraint ${quoteIdent(name)} check (${col} in (${values}));`;
  return [dropLine, addLine].join("\n");
}

/** Partial unique index (ignores `''`/null so drafts can share an empty value). */
export function uniqueIndexSql(tableName: string, column: string): string {
  const name = uniqueIndexName(tableName, column);
  const table = quoteIdent(tableName);
  const col = quoteIdent(column);
  return `create unique index if not exists ${quoteIdent(name)} on ${table} (${col}) where ${col} is not null and ${col} <> '';`;
}

export function dropUniqueIndexSql(tableName: string, column: string): string {
  return `drop index if exists ${quoteIdent(uniqueIndexName(tableName, column))};`;
}

/**
 * All constraint/index statements for a collection: one check per select
 * field, one partial unique index per unique field, and the publish-status
 * check (emitted for every collection — the column exists on every table).
 * Ordered after `createTableSql` in the output so they also apply cleanly to
 * pre-existing tables.
 */
export function constraintSql(collection: CmsCollection): string {
  const sys = systemColumnsFor(collection);
  const blocks: string[] = [];

  for (const field of collection.fields) {
    const column = columnForField(collection, field);
    if (field.type === "select" && field.cardinality !== "multiple") {
      blocks.push(selectCheckConstraintSql(collection.tableName, column, field.options.map((option) => option.value)));
    }
    if (isUniqueField(field)) {
      blocks.push(uniqueIndexSql(collection.tableName, column));
    }
  }

  blocks.push(publishStatusCheckSql(collection.tableName, sys.publishStatus, publishStatuses));

  return blocks.join("\n\n");
}

// --- Trigger -----------------------------------------------------------

export function triggerSqlForTable(tableName: string, modifiedAtColumn: string): string {
  const table = quoteIdent(tableName);
  const triggerFn = quoteIdent(`set_${tableName}_${modifiedAtColumn}`);
  const trigger = quoteIdent(`trg_${tableName}_${modifiedAtColumn}`);

  return [
    `create or replace function ${triggerFn}()`,
    `returns trigger as $$`,
    `begin`,
    `  new.${quoteIdent(modifiedAtColumn)} = now();`,
    `  return new;`,
    `end;`,
    `$$ language plpgsql;`,
    ``,
    `drop trigger if exists ${trigger} on ${table};`,
    `create trigger ${trigger}`,
    `before update on ${table}`,
    `for each row`,
    `execute function ${triggerFn}();`
  ].join("\n");
}

export function triggerSql(collection: CmsCollection): string {
  const sys = systemColumnsFor(collection);
  return triggerSqlForTable(collection.tableName, sys.modifiedAt);
}

// --- Published snapshots ---------------------------------------------------

export function publishFunctionName(tableName: string): string {
  return `cms_publish_${tableName}`;
}

export function snapshotObjectSql(fields: ReadonlyArray<{ key: string; column: string }>): string {
  const groups: string[] = [];
  // Keep well below PostgreSQL's function-argument limit for large registries.
  for (let index = 0; index < fields.length; index += 20) {
    groups.push(`jsonb_build_object(${fields.slice(index, index + 20).flatMap((field) => [sqlStringLiteral(field.key), quoteIdent(field.column)]).join(", ")})`);
  }
  return groups.join(" || ") || "'{}'::jsonb";
}

/** Additive, rerunnable setup. Backfill only existing live rows, never drafts. */
export function snapshotSupportSql(tableName: string, statusColumn: string, snapshotColumn: string, fields: ReadonlyArray<{ key: string; column: string }>): string {
  const table = `public.${quoteIdent(tableName)}`;
  const status = quoteIdent(statusColumn);
  const snapshot = quoteIdent(snapshotColumn);
  const values = snapshotObjectSql(fields);
  const fn = `public.${quoteIdent(publishFunctionName(tableName))}`;
  return [
    `alter table ${table} add column if not exists ${snapshot} jsonb;`,
    `update ${table} set ${snapshot} = ${values} where ${status} = 'published' and ${snapshot} is null;`,
    `create or replace function ${fn}()`,
    `returns bigint language sql security invoker set search_path = '' as $$`,
    `  with promoted as (`,
    `    update ${table} set ${snapshot} = ${values}, ${status} = 'published'`,
    `    where ${status} = 'queued_to_publish' returning 1`,
    `  ) select count(*) from promoted;`,
    `$$;`,
    // The API's service role is the only hosted caller. Plain Postgres owners
    // retain execution; no elevated/SECURITY DEFINER function is introduced.
    `revoke all on function ${fn}() from public;`,
    `do $$ begin`,
    `  if exists (select 1 from pg_roles where rolname = 'anon') then`,
    `    revoke execute on function ${fn}() from anon;`,
    `  end if;`,
    `  if exists (select 1 from pg_roles where rolname = 'authenticated') then`,
    `    revoke execute on function ${fn}() from authenticated;`,
    `  end if;`,
    `  if exists (select 1 from pg_roles where rolname = 'service_role') then`,
    `    grant execute on function ${fn}() to service_role;`,
    `  end if;`,
    // Extensions can be added after the site publication migration. The
    // migration attaches this trigger to tables that were created earlier.
    `  if to_regprocedure('public.cms_track_withdrawal()') is not null then`,
    `    drop trigger if exists cms_track_withdrawal on ${table};`,
    `    create trigger cms_track_withdrawal after update or delete on ${table}`,
    `      for each row execute function public.cms_track_withdrawal();`,
    `  end if;`,
    `  if to_regprocedure('public.cms_capture_version()') is not null then`,
    `    drop trigger if exists cms_capture_version on ${table};`,
    `    create trigger cms_capture_version after update or delete on ${table}`,
    `      for each row execute function public.cms_capture_version();`,
    `  end if;`,
    `end $$;`
  ].join("\n");
}

export function collectionSnapshotSql(collection: CmsCollection): string {
  if (!hasPublishWorkflow(collection)) return "";
  const sys = systemColumnsFor(collection);
  return snapshotSupportSql(collection.tableName, sys.publishStatus, sys.liveValues, collection.fields.map((field) => ({ key: field.key, column: columnForField(collection, field) })));
}

// --- Full schema -----------------------------------------------------------

export function serviceTableAccessSql(tableName: string): string {
  const table = `public.${quoteIdent(tableName)}`;
  return [
    `alter table ${table} enable row level security;`,
    `revoke all on ${table} from public;`,
    `do $$ begin`,
    `  if exists (select 1 from pg_roles where rolname = 'anon') then`,
    `    revoke all on ${table} from anon;`,
    `  end if;`,
    `  if exists (select 1 from pg_roles where rolname = 'authenticated') then`,
    `    revoke all on ${table} from authenticated;`,
    `  end if;`,
    `  if exists (select 1 from pg_roles where rolname = 'service_role') then`,
    `    revoke all on ${table} from service_role;`,
    `    grant select, insert, update, delete on ${table} to service_role;`,
    `  end if;`,
    `end $$;`
  ].join("\n");
}

function tableBlockSql(collection: CmsCollection): string {
  return [
    createTableSql(collection),
    constraintSql(collection),
    triggerSql(collection),
    collectionSnapshotSql(collection),
    serviceTableAccessSql(collection.tableName)
  ].filter(Boolean).join("\n\n");
}

const schemaHeader = [
  "-- Generated by the Three Acts API CMS schema tooling.",
  "-- Review before running. Collection tables are accessible through the application API.",
  "-- gen_random_uuid() needs pgcrypto on Postgres < 13:",
  "--   create extension if not exists pgcrypto;",
  ""
].join("\n");

/** Idempotent collection schema with server-only table access. */
export function fullSchemaSql(registry: readonly CmsCollection[]): string {
  const tables = registry.map(tableBlockSql).join("\n\n");
  // Extensions may refer forward to one another. Install both ends only
  // after every table exists, using the same guards as built-in collections.
  const targets = new Map([...collectionRegistry, ...registry].map(({ id, tableName }) => [id, tableName]));
  const guards: string[] = [];
  for (const source of registry) {
    for (const field of source.fields) {
      if (field.type !== "reference") continue;
      const target = targets.get(field.collectionId);
      if (!target) continue;
      const args = [source.tableName, target, columnForField(source, field), field.key].map(sqlStringLiteral);
      guards.push(`    perform public.cms_guard_reference(${args.join(", ")}, ${field.cardinality === "multiple"});`);
    }
  }
  const links = guards.length ? [
    "", "do $$ begin",
    "  if to_regprocedure('public.cms_guard_reference(text,text,text,text,boolean)') is not null then",
    ...guards, "  end if;", "end $$;", ""
  ].join("\n") : "";
  return `${schemaHeader}\n${tables}\n${links}`;
}
