import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = resolve(process.argv[2] ?? ".");
const stage = mkdtempSync(join(root, ".authoring-"));
const source = join(stage, "src");
const entries = {
  "./cms": "cms/index",
  "./cms/seed": "cms/seed/index",
  "./agency": "agency/index",
  "./agency/sample": "agency/sample",
  "./commerce": "commerce/config",
  "./content-preview": "content/seed-fetch"
};

function run(program, args, cwd = stage) {
  const child = spawnSync(program, args, { cwd, stdio: "inherit" });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${program} failed with exit status ${child.status}`);
}

function prepare(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) {
      prepare(file);
      continue;
    }
    const original = readFileSync(file, "utf8");
    const code = original.replace(/(from\s+|import\()(["'])([^"'\n]+)\2/g, (_, prefix, quote, specifier) => {
      const internal = specifier === "@three-acts/cms-schema"
        ? "cms/index"
        : specifier === "@three-acts/cms-schema/seed"
          ? "cms/seed/index"
          : undefined;
      if (internal) {
        const target = relative(dirname(file), join(source, internal));
        return `${prefix}${quote}${target.startsWith(".") ? target : "./" + target}.js${quote}`;
      }
      const compiled = specifier.startsWith(".") ? specifier.replace(/\.ts$/, "") + ".js" : specifier;
      return `${prefix}${quote}${compiled}${quote}`;
    });
    writeFileSync(file, code);
  }
}

function bindSdkImports(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) bindSdkImports(file);
    else {
      const code = readFileSync(file, "utf8");
      writeFileSync(file, code.replaceAll("@three-acts/platform-contracts/", "@three-acts/sdk/"));
    }
  }
}

try {
  for (const [owner, target] of [["agency", "agency"], ["cms-schema", "cms"]]) {
    cpSync(join(root, "packages", owner, "src"), join(source, target), {
      recursive: true,
      filter: (file) => !file.endsWith(".test.ts")
    });
  }
  mkdirSync(join(source, "commerce"), { recursive: true });
  cpSync(join(root, "packages/ecommerce/src/config.ts"), join(source, "commerce/config.ts"));
  mkdirSync(join(source, "content"), { recursive: true });
  for (const file of ["models.ts", "mappers.ts", "seed-fetch.ts"]) {
    cpSync(join(root, "packages", "content", "src", file), join(source, "content", file));
  }
  prepare(source);
  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: "@three-acts/authoring",
    version: "0.1.0",
    description: "Shared Three Acts registry and Source authoring types",
    type: "module",
    sideEffects: false,
    files: ["dist"],
    exports: Object.fromEntries(Object.entries(entries).map(([key, path]) => [key, key === "./content-preview" ? { types: `./dist/${path}.d.ts`, node: `./dist/${path}.js` } : `./dist/${path}.js`])),
    dependencies: { "@three-acts/sdk": "0.1.0" }
  }, null, 2) + "\n");
  mkdirSync(destination, { recursive: true });
  run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"),
    "--outDir", "dist", "--rootDir", "src", "--module", "NodeNext", "--target", "ES2022", "--strict",
    "--declaration", "--skipLibCheck", ...Object.values(entries).map((path) => `src/${path}.ts`)]);
  bindSdkImports(join(stage, "dist"));
  run("npm", ["pack", "--quiet", "--pack-destination", destination]);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
