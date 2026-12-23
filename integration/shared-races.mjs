import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test } from "node:test";

// Real concurrent psql sessions against shared shops. Every overlap is arranged
// by holding a lock and waiting until PostgreSQL reports the other session blocked.
const [socket, database] = process.argv.slice(2);
assert.match(socket, /^\/tmp\/source-shared\.[a-zA-Z0-9]+$/);

class Session {
  #lines = [];
  #waiting;
  constructor(name) {
    this.name = name;
    this.child = spawn("psql", ["-X", "-qAt", "-h", socket, "-U", "fixture", database], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, PGAPPNAME: name } });
    createInterface({ input: this.child.stdout }).on("line", line => {
      if (!line.startsWith("@done ")) return void this.#lines.push(line);
      const result = { code: line.slice(6), output: this.#lines.join("\n") };
      this.#lines = [];
      this.busy = false;
      this.#waiting(result);
    });
  }
  /** Settles with the SQLSTATE of the statement, `00000` for success. */
  start(sql) {
    assert.ok(!this.busy, `${this.name} is still running`);
    this.busy = true;
    const result = new Promise(resolve => { this.#waiting = resolve; });
    this.child.stdin.write(`${sql};\n\\echo @done :SQLSTATE\n`);
    return result;
  }
  async run(sql) {
    const { code, output } = await this.start(sql);
    assert.equal(code, "00000", `${this.name}: ${sql}`);
    return output;
  }
}
const control = new Session("control");

async function sessions(names, work) {
  const opened = names.map(name => new Session(name));
  try {
    // A deadlock is reported quickly. A test that hangs fails instead.
    for (const session of opened) await session.run("set deadlock_timeout='50ms'; set statement_timeout='10s'");
    await work(...opened);
  } finally {
    for (const { child } of opened) child.kill();
  }
}
/** Resolves once `session` waits for a lock that `holder` has. */
async function blocked(session, holder) {
  const deadline = Date.now() + 10_000;
  while (await control.run(`select exists(select from pg_locks l join pg_stat_activity waiting using (pid)
      join pg_stat_activity holding on holding.pid=any(pg_blocking_pids(l.pid))
      where not l.granted and waiting.application_name='${session.name}' and holding.application_name='${holder.name}')`) !== "t") {
    assert.ok(session.busy, `${session.name} finished without waiting for ${holder.name}`);
    assert.ok(Date.now() < deadline, `${session.name} never waited for ${holder.name}`);
  }
}

const shopOf = (ws, site) => control.run(`select schema_name from source_private.shops where workspace='${ws}' and site='${site}'`);
const install = (ws, site) => `select public.source_shop_install('${ws}','${site}','owner',null)`;
const publishContent = title => `select public.source_shop_publish('one','main','owner',null,'publish',jsonb_build_object(
  'generation',generation,'liveRevision',revision,'collections',collections,'remove','[]'::jsonb,'deletions','[]'::jsonb,'queues','{}'::jsonb,
  'put',jsonb_build_array(jsonb_build_object('collection','custom-events','record',jsonb_build_object('id','race','publishStatus','published',
    'values',jsonb_build_object('title','${title}'),'liveValues',jsonb_build_object('title','${title}'))))))
  from source_private.sites where workspace='one' and slug='main'`;
const product = "11111111-1111-4111-8111-111111111111";
const editProduct = values => `select public.source_shop('one','main','owner',null,'update','${JSON.stringify({ table: "products", values, where: [{ column: "id", op: "eq", value: product }] })}')`;
const revisions = async shop => JSON.parse(await control.run(
  `select jsonb_build_array((select revision from ${shop}.cms_publication),(select revision from source_private.sites where workspace='one' and slug='main'))`));

await control.run(install("one", "main"));
await control.run(publishContent("First"));
const shop = await shopOf("one", "main");
await control.run(`select public.source_shop('one','main','owner',null,'insert','${JSON.stringify({ table: "products", rows: [{
  id: product, title: "Teapot", slug: "teapot", publish_status: "published", published_data: { title: "Teapot" } }] })}')`);

test("a content publish and a product withdrawal don't deadlock", () => sessions(["holder", "publisher", "withdrawer"], async (holder, publisher, withdrawer) => {
  // The publish stops at a content record, after it has locked the website.
  await holder.run("begin; select from source_private.records where workspace='one' and site='main' and id='race' for update");
  const published = publisher.start(publishContent("Second"));
  await blocked(publisher, holder);
  const withdrawn = withdrawer.start(editProduct({ publish_status: "not_published", published_data: null }));
  await blocked(withdrawer, publisher);
  await holder.run("commit");
  assert.deepEqual([(await published).code, (await withdrawn).code], ["00000", "00000"]);
  const [marker, live] = await revisions(shop);
  assert.equal(marker, live);
}));

test("a product edit never puts an older revision back on the website", () => sessions(["holder", "editor", "publisher"], async (holder, editor, publisher) => {
  // The edit starts before one publish and finishes during the next.
  await holder.run(`begin; select from ${shop}.products where id='${product}' for update`);
  const edited = editor.start(editProduct({ title: "Tall teapot" }));
  await blocked(editor, holder);
  await publisher.run(publishContent("Third"));
  await publisher.run("begin");
  await publisher.run(publishContent("Fourth"));
  await holder.run("commit");
  await blocked(editor, publisher);
  await publisher.run("commit");
  assert.equal((await edited).code, "00000");
  const [marker, live] = await revisions(shop);
  assert.equal(live, marker);
}));

// Saves one item, or changes the fields of the collection it is in, on a site without a shop.
const bio = type => JSON.stringify([{ id: "custom-people", label: "People", fields: [{ key: "bio", label: "Bio", type }] }]);
const setBio = type => `update public.agency_documents set document=jsonb_set(document,'{workspaces,0,sites,1,collections}','${bio(type)}') where id='agency'`;
const saveBio = (text, type) => `select public.source_cms('one','blog','owner',null,'commit',jsonb_build_object('generation',generation,
  'collections','${bio(type)}'::jsonb,'remove','[]'::jsonb,'deletions','[]'::jsonb,'publish',false,'put',jsonb_build_array(jsonb_build_object(
  'collection','custom-people','record',jsonb_build_object('id','a','values',jsonb_build_object('bio',E'${text}'),'liveValues',null)))))
  from source_private.sites where workspace='one' and slug='blog'`;

test("a field never becomes short text while somebody saves paragraphs in it", () => sessions(["editor", "manager"], async (editor, manager) => {
  await control.run(setBio("textarea"));
  await editor.run("begin");
  await editor.run(saveBio("One\\nTwo", "textarea"));
  const refused = manager.start(setBio("text"));
  await blocked(manager, editor);
  await editor.run("commit");
  assert.equal((await refused).code, "PT409");
  // The other way round, the editor still has the old fields.
  await control.run(saveBio("One", "textarea"));
  await manager.run("begin");
  await manager.run(setBio("text"));
  const late = editor.start(saveBio("One\\nTwo", "textarea"));
  await blocked(editor, manager);
  await manager.run("commit");
  assert.equal((await late).code, "PT409");
}));

test("two installs of one site create one shop", () => sessions(["first", "second"], async (first, second) => {
  await first.run("begin");
  assert.equal(JSON.parse(await first.run(install("one", "hidden"))).created, true);
  const repeated = second.start(install("one", "hidden"));
  await blocked(second, first);
  await first.run("commit");
  const { code, output } = await repeated;
  assert.equal(code, "00000");
  assert.deepEqual(JSON.parse(output), { created: false, installed: true });
  assert.equal(await control.run("select (select count(*) from source_private.shops)=(select count(*) from pg_namespace where nspname ~ '^shop_[a-f0-9]{32}$')"), "t");
}));

const upgrade = name => `select source_private.add_shop_step((select max(position)+1 from source_private.shop_template),'${name}','alter table {{shop}}.customers add column ${name} text;');
  select source_private.upgrade_shops()`;
async function current(ws, site, column) {
  const { code } = await control.start(`select public.source_shop('${ws}','${site}',null,null,'select','{"table":"customers","select":["${column}"]}')`);
  assert.equal(code, "00000", `${ws}/${site} is missing the step`);
}

test("a shop installed during an upgrade gets the new step", () => sessions(["upgrader", "installer"], async (upgrader, installer) => {
  await upgrader.run("begin");
  await upgrader.run(upgrade("race_one"));
  const installed = installer.start(install("one", "blog"));
  await blocked(installer, upgrader);
  await upgrader.run("commit");
  assert.equal((await installed).code, "00000");
  await current("one", "blog", "race_one");
}));

test("an upgrade started during an install reaches the new shop", () => sessions(["installer", "upgrader"], async (installer, upgrader) => {
  await installer.run("begin");
  await installer.run(install("two", "main"));
  const upgraded = upgrader.start(`begin; ${upgrade("race_two")}; commit`);
  await blocked(upgrader, installer);
  await installer.run("commit");
  assert.equal((await upgraded).code, "00000");
  await current("two", "main", "race_two");
}));

test.after(() => { control.child.kill(); });
