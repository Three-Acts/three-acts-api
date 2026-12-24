// Brings the shared database up to date with schema/shared. CI runs it on every
// merge to main, before the new API goes live. See docs/cms/database-updates.md.
//
//   SUPABASE_DB_URL=... node scripts/update-database.mjs [--plan] [directory]
//
// It uses psql and Node only, so no installed package ever runs next to the
// database password. The repository's logs are public: print file names and
// error messages, never the connection or a row.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** Generated from the site migrations and safe to run again, so it may change. */
const REPEATABLE = new Set(["007_shop_template.sql"]);

/** What a file creates, for databases where somebody ran it by hand. The files not listed can run again. */
const CREATED_BY = {
  "001_source.sql": "source_private.sites",
  "003_history_and_schema.sql": "public.source_history(text,text,text,text,text,jsonb)",
  "004_staging.sql": "source_private.staging",
  "005_forms.sql": "source_private.form_submissions",
  "006_shops.sql": "source_private.shops",
  "010_member_access.sql": "source_private.member_policies",
  "011_member_events.sql": "source_private.member_subscription_events",
  "012_site_automation.sql": "source_private.automation_events",
  "013_live_data.sql": "source_private.live_values",
};

/** Comments, strings and function bodies can hold any words. What is left runs as statements. */
const QUOTED = /--[^\n]*|\/\*[\s\S]*?\*\/|\b[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?\1/g;
/** A SQL-standard function body. Its closing "end" is not the statement that ends a transaction. */
const ATOMIC_BODY = /\bbegin\s+atomic\b(?:\s*|[\s\S]*?;\s*)end\b/gi;
const TRANSACTION = /^(?:begin|commit|end|rollback|abort|start\s+transaction|prepare\s+transaction)\b/i;

/** Only one run changes the database at a time. The lock ends with its transaction. */
const TURN = "select pg_advisory_xact_lock(hashtext('source_updates'));";

export class UpdateError extends Error {}

/** Reads the connection string as people paste it: the password may hold characters a URL would need escaped. */
export function readConnection(value) {
  const url = value?.trim();
  if (!url) throw new UpdateError("SUPABASE_DB_URL is missing. Add it to the repository's Actions secrets.");
  const parts = /^postgres(?:ql)?:\/\/([^:/@\s]+):(.*)@([^@:/?\s]+)(?::(\d+))?\/([^?\s]+)(?:\?(\S*))?$/.exec(url);
  if (!parts) throw new UpdateError("SUPABASE_DB_URL isn't a full connection string. Copy the Session pooler one from Connect in Supabase.");
  const [, user, password, host, port = "5432", database, query] = parts;
  if (!password || /^\[.*\]$/.test(password)) {
    throw new UpdateError("SUPABASE_DB_URL still has the placeholder for the password. Replace it, square brackets included.");
  }
  return {
    PGUSER: decode(user), PGPASSWORD: decode(password), PGHOST: host, PGPORT: port, PGDATABASE: decode(database),
    PGSSLMODE: new URLSearchParams(query).get("sslmode") ?? "require",
  };
}

function decode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

export function readFiles(directory) {
  const names = readdirSync(directory).filter((name) => /^\d/.test(name)).sort();
  const numbers = new Set();
  return names.map((name) => {
    if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(name)) throw new UpdateError(`${name} needs a name such as 009_short_name.sql.`);
    if (numbers.has(name.slice(0, 3))) throw new UpdateError(`Two files have the number ${name.slice(0, 3)}. Give ${name} the next free one.`);
    numbers.add(name.slice(0, 3));
    const sql = readFileSync(join(directory, name), "utf8").replaceAll("\r\n", "\n");
    // One transaction per file, so a file that fails leaves nothing behind.
    const transaction = sql.replace(QUOTED, " ").replace(ATOMIC_BODY, " ").split(";").filter((statement) => TRANSACTION.test(statement.trim()));
    if (!/^(?:\s*(?:--.*)?\n)*begin;\n/.test(sql) || !/\ncommit;\s*$/.test(sql) || transaction.length !== 2) {
      throw new UpdateError(`${name} must start with "begin;" and end with "commit;", each once and on its own line.`);
    }
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

/** Decides what each file needs. Nothing has run yet when this refuses. */
export function planUpdates(files, { recorded, found }) {
  return files.flatMap(({ name, sql, checksum }) => {
    const earlier = recorded[name];
    if (earlier === checksum) return [];
    const renamed = !earlier && Object.keys(recorded).find((other) => recorded[other] === checksum);
    if (renamed) {
      throw new UpdateError(`${name} is the same as ${renamed}, which already ran. Give the file its old name back.`);
    }
    if (earlier && !REPEATABLE.has(name)) {
      throw new UpdateError(`${name} changed after it ran on the database. Put it back as it was and add a new file instead.`);
    }
    return [{ name, sql, checksum, action: !earlier && found.includes(name) ? "note" : "run" }];
  });
}

/**
 * Adds the record to the file's own transaction, so the two can't disagree. The plan was read before this run had
 * its turn, so the record is read again and psql stops if another run got there first. Everything added before the
 * file's own statements shares the line of its "begin;", so line numbers stay those of the file.
 */
export function statementsFor({ name, sql, checksum, action }) {
  const record = `insert into source_updates.files(name,checksum,already_there) values('${name}','${checksum}',${action === "note"})${
    REPEATABLE.has(name) ? "\n  on conflict (name) do update set checksum=excluded.checksum, applied_at=now()" : ""};`;
  const begin = `begin; set local statement_timeout='10min'; ${TURN} set local lock_timeout='20s'; `
    + `select exists(select from source_updates.files where name='${name}' and checksum='${checksum}') as source_done \\gset `
    + `\\\\ \\if :source_done \\\\ \\echo source_done \\\\ \\q \\\\ \\endif`;
  // Exit status 0 is not proof: psql can leave early, or carry on past an error and roll back.
  const committed = `select 'source_committed' where exists(select from source_updates.files where name='${name}' and checksum='${checksum}');`;
  if (action === "note") return `${begin}\n${record}\ncommit;\n${committed}\n`;
  const end = sql.lastIndexOf("\ncommit;");
  return sql.slice(0, end).replace(/^begin;$/m, () => begin) + `\n${record}\nnotify pgrst,'reload schema';\ncommit;\n${committed}\n`;
}

/** Details, hints and context can quote saved content, and so can an error about a value (class 22). */
export function publicError(stderr) {
  const line = stderr.split("\n").find((text) => /\b(ERROR|FATAL|error):/.test(text)) ?? "psql stopped without an error message.";
  return line.replace(/^psql:(?:<stdin>:(\d+))?:?\s*/, (_, number) => number ? `line ${number}: ` : "")
    .replace(/(\b22\w{3}: [^"]*)".*/, "$1(value hidden)").trim();
}

function psql(connection, input) {
  const result = spawnSync("psql", ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-f", "-"], {
    input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "C", PGCONNECT_TIMEOUT: "15", ...connection },
  });
  // psql that quits early (see statementsFor) leaves the rest of a long file unread, which is not a failure.
  if (result.error && result.error.code !== "EPIPE") throw new UpdateError(`psql could not start (${result.error.code}).`);
  if (result.status !== 0) throw new UpdateError(publicError(result.stderr));
  return result.stdout.trim();
}

function readState(connection) {
  const checks = Object.entries(CREATED_BY).map(([name, object]) =>
    `'${name}', ${object.includes("(") ? "to_regprocedure" : "to_regclass"}('${object}') is not null`);
  let state;
  try {
    state = JSON.parse(psql(connection, `begin read only;
select json_build_object('agency', to_regclass('public.agency_documents') is not null,
  'records', to_regclass('source_updates.files') is not null, 'found', json_build_object(${checks.join(", ")}));
commit;`));
  } catch (error) {
    const direct = /^db\..+\.supabase\.co$/.test(connection.PGHOST)
      ? " This is the direct address, which GitHub usually can't reach. Use the Session pooler connection string." : "";
    throw new UpdateError(`The database could not be read. ${error.message}${direct}`);
  }
  if (!state.agency) {
    throw new UpdateError("This isn't the API's database: it has no agency_documents table. Nothing was changed. Check SUPABASE_DB_URL.");
  }
  const recorded = state.records
    ? JSON.parse(psql(connection, "begin read only; select coalesce(json_object_agg(name,checksum),'{}') from source_updates.files; commit;")) : {};
  return { recorded, found: Object.keys(state.found).filter((name) => state.found[name]) };
}

/** A shop taking an order can hold a lock. The file rolled back, so it can simply run again. */
async function apply(connection, update) {
  for (let attempt = 1; ; attempt += 1) {
    try { return psql(connection, statementsFor(update)); }
    catch (error) {
      if (attempt === 3 || !/\b(40P01|55P03)\b/.test(error.message)) {
        throw new UpdateError(`${update.name} failed and was undone. ${error.message}`);
      }
      console.log(`${update.name} had to wait for another change. Trying again.`);
      await wait(5000);
    }
  }
}

function report(lines) {
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((line) => `- ${line}`).join("\n")}\n`);
}

export async function main(args) {
  const planOnly = args.includes("--plan");
  const directory = resolve(args.find((arg) => !arg.startsWith("--")) ?? "schema/shared");
  const connection = readConnection(process.env.SUPABASE_DB_URL);
  if (process.env.GITHUB_ACTIONS) {
    const { PGUSER, PGPASSWORD, PGHOST } = connection;
    for (const value of [PGPASSWORD, PGHOST, PGUSER, PGUSER.split(".")[1]]) if (value) console.log(`::add-mask::${value.replaceAll("%", "%25")}`);
  }
  const updates = planUpdates(readFiles(directory), readState(connection));
  if (!updates.length) return report(["The database is up to date. Nothing to run."]);
  if (planOnly) {
    return report(updates.map(({ name, action }) => action === "note"
      ? `${name} is already in the database. It will be recorded, not run.` : `${name} will run when this is merged.`));
  }
  psql(connection, `begin;
${TURN}
create schema if not exists source_updates;
create table if not exists source_updates.files (
  name text primary key, checksum text not null, already_there boolean not null, applied_at timestamptz not null default now());
commit;`);
  for (const update of updates) {
    const output = await apply(connection, update);
    const lines = output.split("\n");
    if (!lines.includes("source_committed") && !lines.includes("source_done")) {
      throw new UpdateError(`${update.name} did not run to the end, so it isn't recorded as run. Take out psql commands such as \\q.`);
    }
    const done = update.action === "note" ? `${update.name} was already in the database. Recorded.` : `${update.name} ran.`;
    report([lines.includes("source_done") ? `${update.name} was already run by another update. Nothing to do.` : done]);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    const message = error instanceof UpdateError ? error.message : `Unexpected failure (${error.name}).`;
    console.error(process.env.GITHUB_ACTIONS ? `::error::${message}` : message);
    process.exitCode = 1;
  });
}
