import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [sdkFile, destination = "."] = process.argv.slice(2);
if (!sdkFile) throw new Error("Usage: node scripts/pack-contracts.mjs <sdk.tgz> [destination]");

const sdk = resolve(sdkFile);
const output = resolve(destination);

// The API repository is public. Keep this list limited to the public wire
// contracts and codecs used by API handlers and Source's authoring build.
const entries = {
  auth: ["api-contract", "models"],
  cms: ["analytics", "contracts", "files", "images", "rich-text", "schema-markup", "title-template"],
  commerce: ["api-contract", "models", "presentation", "read-models"],
  content: ["mappers", "models"],
  forms: ["api-contract", "models", "validate"]
};

const stage = mkdtempSync(join(tmpdir(), "three-acts-contracts-"));

function run(program, args, capture = false) {
  const execution = spawnSync(program, args, {
    cwd: stage,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"]
  });
  if (execution.error) throw execution.error;
  if (execution.status !== 0) throw new Error(`${program} failed with exit status ${execution.status}`);
  return execution.stdout;
}

try {
  const producer = JSON.parse(run("tar", ["-xOf", sdk, "package/package.json"], true));
  if (producer.name !== "@three-acts/sdk" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(producer.version)) {
    throw new Error("Expected a versioned Three Acts SDK archive.");
  }

  const paths = [...Object.entries(entries).flatMap(([area, modules]) => modules.map((module) => `${area}/${module}`)), "site-contract"];
  const selected = paths.flatMap((path) => ["js", "d.ts"].map((ext) => `package/dist/${path}.${ext}`));
  run("tar", ["-xf", sdk, "--strip-components", "1", ...selected]);

  for (const [area, modules] of Object.entries(entries)) {
    const code = modules.map((module) => `export * from "./${module}.js";\n`).join("");
    for (const ext of ["js", "d.ts"]) writeFileSync(join(stage, "dist", area, `index.${ext}`), code);
  }

  for (const file of selected) {
    const source = readFileSync(join(stage, file.replace(/^package\//, "")), "utf8");
    for (const match of source.matchAll(/(?:from\s+|import\s*)["']([^"']+)["']/g)) {
      if (!match[1].startsWith(".")) throw new Error(`Unexpected contracts import in ${file}: ${match[1]}`);
    }
  }

  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: "@three-acts/platform-contracts",
    version: producer.version,
    description: "Public wire contracts and codecs from the Three Acts SDK",
    type: "module",
    sideEffects: false,
    files: ["dist"],
    exports: {
      ...Object.fromEntries(Object.keys(entries).map((area) => [`./${area}`, `./dist/${area}/index.js`])),
      "./site": "./dist/site-contract.js"
    }
  }, null, 2) + "\n");
  mkdirSync(output, { recursive: true });
  run("npm", ["pack", "--quiet", "--pack-destination", output]);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
