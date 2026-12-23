import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planUpdates, publicError, readConnection, readFiles, statementsFor } from "../scripts/update-database.mjs";

const pooler = "aws-0-eu-west-1.pooler.supabase.com:5432/postgres";

test("a connection string works as people paste it", () => {
  const read = (password) => readConnection(` postgresql://postgres.abc:${password}@${pooler}\n`);
  assert.deepEqual(read("simple"), {
    PGUSER: "postgres.abc", PGPASSWORD: "simple", PGHOST: "aws-0-eu-west-1.pooler.supabase.com",
    PGPORT: "5432", PGDATABASE: "postgres", PGSSLMODE: "require",
  });
  assert.equal(read("a@b:c/d#e?f").PGPASSWORD, "a@b:c/d#e?f");
  assert.equal(read("a%40b").PGPASSWORD, "a@b");
  assert.equal(read("100%").PGPASSWORD, "100%");
});

test("an incomplete connection string is explained without repeating it", () => {
  for (const [value, message] of [
    [undefined, /is missing/], ["  ", /is missing/], ["https://abc.supabase.co", /isn't a full connection string/],
    [`postgresql://postgres.abc:[YOUR-PASSWORD]@${pooler}`, /placeholder/], [`postgresql://postgres.abc:@${pooler}`, /placeholder/],
  ]) assert.throws(() => readConnection(value), (error) => message.test(error.message) && !error.message.includes("abc"));
});

test("every shared file can run in one transaction with its record", () => {
  const files = readFiles("schema/shared");
  assert.deepEqual(files.map(({ name }) => name.slice(0, 3)), files.map((_, index) => String(index + 1).padStart(3, "0")));
  for (const file of files) {
    const run = statementsFor({ ...file, action: "run" });
    assert.equal(run.match(/^commit;$/gm).length, 1, file.name);
    // Only the committed record, read back after the file, counts as success.
    assert.match(run, new RegExp(`\ncommit;\nselect 'source_committed' where exists[^\n]*name='${file.name}' and checksum='${file.checksum}'\\);\n$`), file.name);
    assert.ok(run.indexOf("insert into source_updates.files") > run.indexOf("begin; set local"), file.name);
    // One run at a time, and the record is read again once it is this run's turn. Error lines stay those of the file.
    assert.ok(run.indexOf("pg_advisory_xact_lock") < run.indexOf("source_done"), file.name);
    assert.equal(run.split("\n").indexOf(run.split("\n").find((line) => line.startsWith("begin; set local"))), file.sql.split("\n").indexOf("begin;"), file.name);
  }
});

test("a file that would run only in part is refused", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "updates-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const read = (sql, name = "001_a.sql") => { writeFileSync(join(directory, name), sql); return readFiles(directory); };
  assert.equal(read("-- Why.\n\nbegin;\nselect 1;\ncommit;\n").length, 1);
  for (const sql of ["select 1;\n", "begin;\nselect 1;\n", "begin;\ncommit;\nselect 1;\n", "select 1;\nbegin;\ncommit;\n",
    "begin;\ncommit;\nbegin;\ncommit;\n"]) assert.throws(() => read(sql), /must start with "begin;"/, sql);
  read("begin;\nselect 1;\ncommit;\n");
  for (const inner of ["COMMIT;", "Commit ;", "end;", "ROLLBACK;", "abort;", "begin;", "select 1; commit;", "commit and chain;",
    "start transaction;", "/* why */ End Transaction;"]) {
    assert.throws(() => read(`begin;\ncreate table a (id int);\n${inner}\nselect 1;\ncommit;\n`), /must start with "begin;"/, inner);
  }
  // The same words inside a function body, a string or a comment are not statements.
  assert.equal(read(`begin;
create function f() returns void language plpgsql as $body$
begin
  perform 1;
  commit;
end;
$body$;
do $$ begin null; end; $$;
select 'it''s; commit;', case when true then 1 end; -- commit;
/* rollback; */
commit;
`).length, 1);
  // A SQL-standard body ends in "end", which is not the transaction statement.
  assert.equal(read(`begin;
create function g(n int) returns int language sql begin atomic
  select case when n > 0 then n end;
  select n;
end;
create procedure p() language sql BEGIN ATOMIC END;
commit;
`).length, 1);
  assert.throws(() => read("begin;\ncreate function g() returns int language sql begin atomic select 1; end;\nend;\ncommit;\n"), /must start with "begin;"/);
  read("begin;\nselect 1;\ncommit;\n");
  assert.throws(() => read("begin;\nselect 1;\ncommit;\n", "001_b.sql"), /number 001/);
});

test("each file runs once, unless it is generated", () => {
  const file = (name, checksum) => ({ name, sql: "", checksum });
  const actions = (files, recorded, found = []) => planUpdates(files, { recorded, found }).map(({ name, action }) => [name, action]);
  const files = [file("006_shops.sql", "a"), file("007_shop_template.sql", "b"), file("009_next.sql", "c")];
  assert.deepEqual(actions(files, {}, ["006_shops.sql"]), [["006_shops.sql", "note"], ["007_shop_template.sql", "run"], ["009_next.sql", "run"]]);
  assert.deepEqual(actions(files, { "006_shops.sql": "a", "007_shop_template.sql": "old", "009_next.sql": "c" }), [["007_shop_template.sql", "run"]]);
  assert.throws(() => actions(files, { "009_next.sql": "old" }), /009_next.sql changed after it ran/);
  assert.throws(() => actions([file("010_next.sql", "c")], { "009_next.sql": "c" }), /010_next.sql is the same as 009_next.sql, which already ran/);
});

test("an error in the public log never quotes saved content", () => {
  const stderr = "psql:<stdin>:12: ERROR:  23505: duplicate key value violates unique constraint \"people_email_key\"\nDETAIL:  Key (email)=(someone@example.test) already exists.\nLOCATION:  x.c:1\n";
  assert.equal(publicError(stderr), 'line 12: ERROR:  23505: duplicate key value violates unique constraint "people_email_key"');
  assert.equal(publicError('psql:<stdin>:3: ERROR:  22P02: invalid input syntax for type integer: "someone@example.test"'),
    "line 3: ERROR:  22P02: invalid input syntax for type integer: (value hidden)");
});
