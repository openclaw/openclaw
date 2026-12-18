import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  options: { module: { type: "string" }, count: { type: "boolean" } },
  allowPositionals: true,
});
if (positionals.length !== 1) {
  throw new Error("Expected an extracted package root");
}
const { collectPackageDistImportErrors, collectPackageDistImports } = await import(
  values.module
    ? pathToFileURL(path.resolve(values.module)).href
    : new URL("../lib/package-dist-imports.mjs", import.meta.url).href
);
const root = path.resolve(positionals[0]);
const files = [];
const pending = [root];
while (pending.length) {
  const directory = pending.pop();
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      pending.push(file);
    } else if (entry.isFile()) {
      files.push(path.relative(root, file).replaceAll("\\", "/"));
    }
  }
}
const readText = (file) => fs.readFileSync(path.join(root, file), "utf8");
const originalParse = JSON.parse;
const originalIsArray = Array.isArray;
const countParses = values.count;
let parses = 0;
let parsedBytes = 0;
let arrayChecks = 0;
let imports;
let errors;
const startedAt = performance.now();
const packageJsons = new Map(
  files
    .filter((file) => path.posix.basename(file) === "package.json")
    .map((file) => [file, readText(file)]),
);
const manifests = countParses ? new Set(packageJsons.values()) : undefined;
try {
  if (countParses) {
    Array.isArray = (value) => {
      arrayChecks++;
      return originalIsArray(value);
    };
    JSON.parse = (source, reviver) => {
      if (manifests.has(source)) {
        parses++;
        parsedBytes += Buffer.byteLength(source);
      }
      return originalParse(source, reviver);
    };
  }
  imports = collectPackageDistImports({ files, readText, packageJsons });
  errors = collectPackageDistImportErrors({ files, imports, packageJsons });
} finally {
  JSON.parse = originalParse;
  Array.isArray = originalIsArray;
}
const durationMs = performance.now() - startedAt;
if (errors.length) {
  throw new Error(errors.slice(0, 10).join("\n"));
}
console.log(
  JSON.stringify({
    files: files.length,
    javascriptFiles: files.filter(
      (file) => /\.(?:cjs|js|mjs)$/u.test(file) && !/(?:^|\/)node_modules\//u.test(file),
    ).length,
    manifests: packageJsons.size,
    imports: imports.length,
    ...(countParses ? { parses, parsedBytes, arrayChecks } : {}),
    durationMs,
    sha256: createHash("sha256").update(JSON.stringify(imports)).digest("hex"),
  }),
);
