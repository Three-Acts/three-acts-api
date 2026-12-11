import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const [output = ".", version] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version ?? "")) {
  throw new Error("Usage: node scripts/pack-authoring.mjs <output directory> <SDK version>");
}

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = resolve(output);
const sourceRoot = join(root, "src");
const stage = mkdtempSync(join(root, ".authoring-"));
const source = join(stage, "src");
const entries = {
  "./cms": "cms/index",
  "./cms/seed": "cms/seed/index",
  "./agency": "agency/index",
  "./agency/sample": "agency/sample",
  "./commerce": "commerce/config"
};
const domains = { "cms-schema": "cms", agency: "agency", ecommerce: "commerce" };

function run(program, args) {
  const child = spawnSync(program, args, { cwd: stage, stdio: "inherit" });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${program} failed with exit status ${child.status}`);
}

function walk(directory, map) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) walk(file, map);
    else writeFileSync(file, map(file, readFileSync(file, "utf8")));
  }
}

function stagedImport(file, specifier) {
  if (!specifier.startsWith(".")) return specifier;
  const [stageDomain, ...fileParts] = relative(source, file).split(sep);
  const apiDomain = Object.keys(domains).find((name) => domains[name] === stageDomain);
  const original = join(sourceRoot, "domains", apiDomain, ...fileParts);
  const target = resolve(dirname(original), specifier).replace(/\.[jt]s$/, "");
  const [area, owner, ...remainder] = relative(sourceRoot, target).split(sep);
  if (area === "contracts") {
    if (owner === "site-contract") return "#contracts/site";
    return `#contracts/${owner}`;
  }
  if (area !== "domains" || !Object.hasOwn(domains, owner)) {
    throw new Error(`Unsupported authoring dependency in ${relative(source, file)}: ${specifier}`);
  }
  const emitted = relative(dirname(file), join(source, domains[owner], ...remainder)).split(sep).join("/");
  return `${emitted.startsWith(".") ? emitted : "./" + emitted}.js`;
}

try {
  for (const owner of ["agency", "cms-schema"]) {
    cpSync(join(sourceRoot, "domains", owner), join(source, domains[owner]), {
      recursive: true,
      filter: (file) => !file.endsWith(".test.ts")
    });
  }
  mkdirSync(join(source, "commerce"), { recursive: true });
  cpSync(join(sourceRoot, "domains/ecommerce/config.ts"), join(source, "commerce/config.ts"));
  walk(source, (file, code) => code.replace(/(from\s+|import\()(["'])([^"'\n]+)\2/g, (_, prefix, quote, specifier) =>
    `${prefix}${quote}${stagedImport(file, specifier)}${quote}`));
  cpSync(join(sourceRoot, "contracts"), join(source, "contracts"), { recursive: true });
  const imports = {
    ...Object.fromEntries(["auth", "cms", "commerce", "content", "forms"].map((area) => [`#contracts/${area}`, `./src/contracts/${area}/index.ts`])),
    "#contracts/site": "./src/contracts/site-contract.ts"
  };
  const manifest = {
    name: "@three-acts/authoring",
    version,
    description: "Private Three Acts Source authoring and preview support",
    type: "module",
    sideEffects: false,
    files: ["dist"],
    exports: Object.fromEntries(Object.entries(entries).map(([key, path]) => [key, `./dist/${path}.js`])),
    dependencies: { "@three-acts/sdk": version }
  };
  const packageFile = join(stage, "package.json");
  writeFileSync(packageFile, JSON.stringify({ ...manifest, imports }));
  mkdirSync(destination, { recursive: true });
  run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"),
    "--outDir", "dist", "--rootDir", "src", "--module", "NodeNext", "--target", "ES2022", "--strict",
    "--declaration", "--skipLibCheck", ...Object.values(entries).map((path) => `src/${path}.ts`)]);
  rmSync(join(stage, "dist/contracts"), { force: true, recursive: true });
  walk(join(stage, "dist"), (_file, code) => code.replaceAll("#contracts/", "@three-acts/sdk/"));
  writeFileSync(packageFile, JSON.stringify(manifest, null, 2) + "\n");
  run("npm", ["pack", "--quiet", "--pack-destination", destination]);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
